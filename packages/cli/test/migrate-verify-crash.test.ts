// TypeScript itself crashing while `migrate convex --verify` checks the converted folder (#911: 5.9.3 threw a `TypeError`
// from its checker, once in 15 runs over the same files). It costs the file it crashed on its type errors, and says so:
// never the report, never another file's errors, and never a check that reads as whole.
//
// As in codegen-ts-crash.test.ts, the checker of a program that crashed answers nothing it should from then on.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type TS from "typescript";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { migrateCommand } from "../src/migrate/command.ts";
import { verifyMigration } from "../src/migrate/verify.ts";
import { TMP } from "./helpers.ts";

const rig = vi.hoisted(() => ({ on: (_file: string): "crash" | "bug" | undefined => undefined }));

vi.mock("typescript", async (importOriginal) => {
  const ts = (await importOriginal<{ default: typeof TS }>()).default;
  const createProgram = (...args: unknown[]) => {
    const program = (ts.createProgram as (...a: unknown[]) => TS.Program)(...args);
    const diagnostics = program.getSemanticDiagnostics.bind(program);
    let broken = false;
    program.getSemanticDiagnostics = (sf, token) => {
      const what = sf && rig.on(sf.fileName);
      if (what === "bug") throw new TypeError("a bug of the command's own");
      if (what) {
        broken = true;
        (ts as unknown as { Debug: { fail(m: string): never } }).Debug.fail("No parent");
      }
      return broken ? [] : diagnostics(sf, token);
    };
    return program;
  };
  return { default: new Proxy(ts, { get: (t, p) => (p === "createProgram" ? createProgram : Reflect.get(t, p)) }) };
});

const root = join(TMP, `verify-crash-${process.pid}`);
const dir = join(root, "ember");
const compilerOptions = { types: [] };
beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const n of ["a", "b", "c"]) writeFileSync(join(dir, `${n}.ts`), `export const wrong: string = 1;\n`);
  rig.on = () => undefined;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const wrong = (n: string) => `${n}.ts:1: Type 'number' is not assignable to type 'string'.`;
const crashed = (n: string) => `${n}.ts: TypeScript itself crashed while checking this file (Debug Failure. No parent): its type errors are not listed; run \`tsc --noEmit\` to see them`;
const ours = (d: string[]) => d.filter((l) => /^\w+\.ts/.test(l));

it("a crash is one line for its file, and the errors of the others are all listed", async () => {
  expect(await verifyMigration(dir, { compilerOptions })).not.toHaveProperty("crashed");
  rig.on = (f) => (f.endsWith("/b.ts") ? "crash" : undefined);
  const v = await verifyMigration(dir, { compilerOptions });
  expect(ours(v.diagnostics).sort()).toEqual([crashed("b"), wrong("a"), wrong("c")].sort());
  expect(v.crashed).toEqual({ unchecked: 1, files: [{ file: "b.ts", stack: expect.stringMatching(/No parent[\s\S]*\n\s+at /) }] });
});

it("crash after crash: it stops, and counts the files it did not ask about", async () => {
  for (let i = 0; i < 9; i++) writeFileSync(join(dir, `d${i}.ts`), `export const wrong: string = 1;\n`);
  rig.on = () => "crash";
  const v = await verifyMigration(dir, { compilerOptions });
  expect(v.crashed!.files).toHaveLength(5);
  expect(v.crashed!.unchecked).toBeGreaterThanOrEqual(12);
});

it("an exception that is not TypeScript's goes through", async () => {
  rig.on = () => "bug";
  await expect(verifyMigration(dir, { compilerOptions })).rejects.toThrow("a bug of the command's own");
});

it("the command: the report comes out, it says that the check is not whole, and the exit code is 1", async () => {
  const src = join(root, "convex");
  mkdirSync(src);
  writeFileSync(join(src, "schema.ts"), `import { defineSchema } from "convex/server";\nexport default defineSchema({});\n`);
  writeFileSync(join(src, "plain.ts"), `export const fine = 1;\n`);
  for (const n of ["a", "b", "c"]) rmSync(join(dir, `${n}.ts`));
  // (The package's sources: nothing is built here.)
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { customConditions: ["@freecorps/ember-source"], types: ["node"] } }));
  const command = async () => {
    const said: string[] = [];
    const spies = (["log", "error", "warn"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void said.push(a.join(" "))));
    const out = vi.spyOn(process.stdout, "write").mockImplementation((s) => (said.push(String(s)), true));
    try {
      return { code: await migrateCommand(["convex", "--src", src, "--out", dir, "--force", "--verify"]), text: said.join("\n") };
    } finally {
      for (const s of [...spies, out]) s.mockRestore();
    }
  };
  const clean = await command();
  expect(clean.text).toMatch(/verify: codegen ok, 0 type error\(s\)$/m);
  expect(clean.code).toBe(0);

  rig.on = (f) => (f.endsWith("/plain.ts") ? "crash" : undefined);
  const { code, text } = await command();
  expect(code).toBe(1);
  expect(text).toContain(`tsc: ${crashed("plain")}`);
  expect(text).toMatch(/TypeScript crashed on plain\.ts: [\s\S]*\n\s+at /);
  expect(text).toMatch(/verify: codegen ok, 0 type error\(s\); the check is not whole: TypeScript itself crashed, and 1 file\(s\) are not checked$/m);
});
