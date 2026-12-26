// Projects of a test's own, whose suites run in a Vitest of their own.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

export const REPO = fileURLToPath(new URL("../../..", import.meta.url));
export const COMPILER: ts.CompilerOptions = { customConditions: ["@freecorps/ember-source"], types: ["node"] };
/** `vite/client`, as far as a test names it (Vite is no dependency of this package). */
const VITE = "interface ImportMeta { glob(pattern: string | string[]): Record<string, () => Promise<unknown>> }\n";

export const put = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
/** What a project has around its folders: Vite's types, and Vitest's config. */
export const PROJECT = {
  "node_modules/vite/package.json": '{ "name": "vite", "version": "0.0.0" }',
  "node_modules/vite/client.d.ts": VITE,
  "vitest.config.ts": `import { defineConfig } from "vitest/config";\nimport { sourceResolve } from ${JSON.stringify(join(REPO, "vitest.shared.mjs"))};\nexport default defineConfig({ ...sourceResolve, test: { include: ["ember/**/*.test.ts", "tests/**/*.test.ts"], maxWorkers: 1 } });\n`,
};
/** Runs a project's own tests; how many passed. */
export async function runSuite(dir: string, config = "vitest.config.ts"): Promise<{ passed: number; failed: string[] }> {
  const bin = join(REPO, "node_modules/vitest/vitest.mjs");
  const { stdout } = await promisify(execFile)(process.execPath, [bin, "run", "--root", dir, "--config", config, "--reporter=json"], { cwd: dir, maxBuffer: 2 ** 26, env: { ...process.env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined } }).catch((e: { stdout: string }) => e);
  const r = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { numPassedTests: number; testResults: Array<{ name: string; message: string; status: string; assertionResults: Array<{ status: string; fullName: string; failureMessages: string[] }> }> };
  return {
    passed: r.numPassedTests,
    failed: r.testResults.flatMap((f) => [...(f.message ? [`${f.name}: ${f.message}`] : []), ...f.assertionResults.filter((a) => a.status !== "passed").map((a) => `${a.fullName}: ${a.failureMessages.join("\n")}`)]),
  };
}
export const typeErrors = (dir: string, files: string[]) => {
  const program = ts.createProgram(files.map((f) => join(dir, f)), { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, allowImportingTsExtensions: true, noUnusedLocals: true, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], ...COMPILER });
  return files.flatMap((f) => ts.getPreEmitDiagnostics(program, program.getSourceFile(join(dir, f))).map((d) => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`));
};
