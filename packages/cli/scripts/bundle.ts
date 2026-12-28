// How the published CLI is made one file (`dist/index.js`): for scripts/build.ts, and for the tests of what it loads.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BuildOptions, Plugin } from "esbuild";

const CLI = resolve(import.meta.dirname, "..");

/**
 * An `import` of an external package stands at the top of the one file, so it would run with every command, whichever
 * file of `src/` has it. TypeScript is the biggest, and few commands use it: here `import ts from "typescript"` is a
 * module of the bundle, which runs when the first file that imports it does. Files that need TypeScript are loaded with
 * `import()` for this (test/startup.test.ts).
 *
 * `require` and not `await import()`: no file has to wait for it, and Node does not scan TypeScript's 9 MB for its
 * exports first. `import.meta.resolve` finds the same file as `import`, and says the same when there is none.
 */
const lazyTypeScript: Plugin = {
  name: "lazy-typescript",
  setup(b) {
    b.onResolve({ filter: /^typescript$/ }, () => ({ path: "typescript", namespace: "lazy" }));
    b.onLoad({ filter: /.*/, namespace: "lazy" }, () => ({
      contents: `import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const file = fileURLToPath(import.meta.resolve("typescript"));
const load = () => {
  try {
    return createRequire(import.meta.url)(file);
  } catch (e) {
    throw new Error(\`TypeScript did not load (\${file}): \${e?.message ?? e}\`, { cause: e });
  }
};
export default load();`,
    }));
  },
};

/** `entry` and what it imports of the repository as one file. The packages the CLI depends on stay outside. */
export function cliBundle(outfile: string, entry: string = join(CLI, "src/index.ts")): BuildOptions {
  const { dependencies } = JSON.parse(readFileSync(join(CLI, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  return {
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    external: Object.keys(dependencies).flatMap((d) => [d, `${d}/*`]),
    plugins: [lazyTypeScript],
    logLevel: "warning",
  };
}
