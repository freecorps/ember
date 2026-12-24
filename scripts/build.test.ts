import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { missingOutputs, publishablePackages } from "./build.ts";

const tmp = mkdtempSync(join(tmpdir(), "ember-build-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const entry = (name: string) => ({ "@freecorps/ember-source": `./src/${name}.ts`, types: `./dist/${name}.d.ts`, default: `./dist/${name}.js` });
let n = 0;
const missing = (exports: unknown, files: string[]) => {
  const dir = join(tmp, String(n++));
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), "");
  }
  return missingOutputs({ dir, name: "p", json: { exports } });
};

test("every file of dist/ that `exports` names has to be there, its types too", () => {
  const all = ["dist/index.js", "dist/index.d.ts", "dist/react.js", "dist/react.d.ts"];
  const exports = { ".": entry("index"), "./react": entry("react"), "./app.plugin.js": "./app.plugin.js" };
  expect(missing(exports, all)).toEqual([]);
  for (const f of all) expect(missing(exports, all.filter((g) => g !== f))).toEqual([f]);
});

test("a package with no root entry needs no dist/index.js; one that names no built file is refused", () => {
  expect(missing({ "./react": entry("react") }, ["dist/react.js", "dist/react.d.ts"])).toEqual([]);
  expect(() => missing({ "./package.json": "./package.json" }, [])).toThrow("name no file of dist/");
});

test("the CLI's bin loads dist/index.js, and its exports name it", () => {
  const cli = publishablePackages().find((p) => p.name === "@freecorps/ember-cli")!;
  expect(missingOutputs({ ...cli, dir: join(tmp, "nothing") })).toContain("dist/index.js");
});
