// What `ember codegen` takes for a module of functions (`src/modules.ts`), by the name of the file.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { discover } from "../src/modules.ts";

let dir: string | undefined;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
function folder(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), "ember-modules-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}
const FUNCTION = 'import { query } from "./_generated/server";\nexport const list = query({ handler: () => 1 });\n';

it("a file with two dots in its name is no module, as in Convex, and Ember's own configs are found", () => {
  const names = ["a.ts", "lib/b.tsx", "schema.ts", "auth.config.ts", "ember.config.ts", "import.config.ts", "a.test.ts", "lib/b.spec.ts", "test.setup.ts", "lib/test.helpers.js", "vitest.config.ts", "types.d.ts", "_generated/api.ts"];
  const found = discover(folder(Object.fromEntries(names.map((n) => [n, "export const x = 1;\n"]))));
  expect(found.modules.map((m) => m.path)).toEqual(["a", "lib/b"]);
  expect([found.schema, found.authConfig, found.appConfig, found.importConfig]).toEqual(["schema.ts", "auth.config.ts", "ember.config.ts", "import.config.ts"].map((n) => join(dir!, n)));
});

it("but one that registers functions is an error, since nobody could call them; a test may", () => {
  expect(discover(folder({ "a.test.ts": FUNCTION, "a.ts": FUNCTION })).modules.map((m) => m.path)).toEqual(["a"]);
  rmSync(dir!, { recursive: true });
  expect(() => discover(folder({ "lib/seats.v2.ts": FUNCTION }))).toThrow('Bad module path "lib/seats.v2": a file with two dots in its name is no module, and this one registers functions');
});

it("a name that is no path is still an error", () => {
  expect(() => discover(folder({ "a b.ts": "" }))).toThrow('Bad module path "a b"');
});
