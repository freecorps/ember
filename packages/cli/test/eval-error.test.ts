// An error thrown while codegen evaluates the app's code names the app's file and line (#245), not a line of the bundle
// it was evaluated as.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const project = sampleProject("evalerror");
const original = readFileSync(join(project.dir, "schema.ts"), "utf8");
const written: string[] = [];
const write = (path: string, text: string) => {
  const p = join(project.root, path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  written.push(p);
};
beforeEach(() => {
  for (const p of written.splice(0)) rmSync(p, { force: true });
  writeFileSync(join(project.dir, "schema.ts"), original);
});
afterAll(() => cleanup(project));

const failure = async (): Promise<Error> => {
  const e = await codegen(project).then(
    () => undefined,
    (x: unknown) => x as Error,
  );
  if (!e) throw new Error("codegen should have failed");
  expect(e.message).not.toMatch(/ember-eval|eval-[0-9a-f]{12}/);
  return e;
};

describe("an error thrown while the app's code is evaluated", () => {
  it("in a module: its file, line and column; the cause is the error itself", async () => {
    write("ember/billing.ts", `// A comment\nexport type Plan = { name: string };\n\nconst plans: Plan[] = [];\nexport const first = plans[0]!.name;\n`);
    const e = await failure();
    expect(e.message).toBe("ember/billing.ts:5:32: Cannot read properties of undefined (reading 'name')");
    expect(e.cause).toBeInstanceOf(TypeError);
    expect(e.stack).toContain(`${join(project.dir, "billing.ts")}:5:32`);
  });

  it("in a helper the module calls: the line of the helper", async () => {
    write("ember/lib/price.ts", `export function price(x: { cents?: { n: number } }): number {\n  return x.cents!.n;\n}\n`);
    write("ember/billing.ts", `import { price } from "./lib/price";\nexport const p = price({});\n`);
    const e = await failure();
    expect(e.message).toMatch(/^ember\/lib\/price\.ts:2:19: /);
    expect(e.stack).toContain(`${join(project.dir, "billing.ts")}:2:18`);
  });

  it("inside a library, however deep: the app's line that called it", async () => {
    write(
      "node_modules/deep-lib/index.js",
      `export function build(n) { if (n === 0) throw new RangeError("too deep"); return build(n - 1); }\n`,
    );
    write("node_modules/deep-lib/package.json", JSON.stringify({ name: "deep-lib", type: "module", main: "index.js" }));
    write("ember/billing.ts", `import { build } from "deep-lib";\n\nexport const x = build(30);\n`);
    const e = await failure();
    expect(e.message).toBe("ember/billing.ts:3:18: too deep");
    expect(e.name).toBe("RangeError");
  });

  it("a schema's own refusal: the call in schema.ts", async () => {
    write("ember/schema.ts", `import { defineSchema, defineTable, v } from "@freecorps/ember-server";\n\nexport default defineSchema({\n  notes: defineTable({ body: v.string() }).index("by_x", ["nope" as never]),\n});\n`);
    expect((await failure()).message).toBe("ember/schema.ts:3:16: Table notes: index by_x uses unknown field nope");
  });

  it("a package that throws as it loads: the package's file, and the app's module that imports it", async () => {
    write("node_modules/bad-lib/index.js", `import "./inner.js";\n`);
    write("node_modules/bad-lib/inner.js", `throw new Error("needs a browser");\n`);
    write("node_modules/bad-lib/package.json", JSON.stringify({ name: "bad-lib", type: "module", main: "index.js" }));
    write("ember/billing.ts", `import { helper } from "./lib/uses";\nexport const x = helper;\n`);
    write("ember/lib/uses.ts", `import "bad-lib";\nexport const helper = 1;\n`);
    expect((await failure()).message).toBe("node_modules/bad-lib/inner.js:1:7 (imported by ember/lib/uses.ts): needs a browser");
  });

  it("with top-level await (evaluated as an ES module)", async () => {
    write("ember/billing.ts", `const wait = await Promise.resolve(undefined as unknown as { a: { b: number } });\n\nexport const x = wait.a.b;\n`);
    expect((await failure()).message).toBe("ember/billing.ts:3:23: Cannot read properties of undefined (reading 'a')");
  });

  it("something thrown that is not an Error: what it was", async () => {
    write("ember/billing.ts", `throw { code: "nope" };\nexport const x = 1;\n`);
    expect((await failure()).message).toBe(`the project's code threw {"code":"nope"} while it was evaluated (not an Error, so it has no line to show)`);
  });

  it("a syntax error keeps esbuild's own message (it names the file)", async () => {
    write("ember/billing.ts", `export const x = ;\n`);
    expect((await failure()).message).toMatch(/billing\.ts:1:17: ERROR: Unexpected ";"/);
  });
});
