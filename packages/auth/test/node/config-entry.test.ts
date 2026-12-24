/**
 * What `auth.config.ts` imports (`@freecorps/ember-auth`, `/plugins`) is type-checked in the app's own program, which
 * may have no Workers types (bench/megatenant has none): no file reached from there, type imports included, is
 * `adapter.ts` or names one of those globals.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/.*/g, "");

/** Every source file reached from `entry`, each with the files that lead to it. */
function reached(entry: string): Map<string, string[]> {
  const paths = new Map([[join(src, entry), [entry]]]);
  for (const [file, path] of paths) {
    for (const m of code(file).matchAll(/\b(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+\.ts)"/g)) {
      const next = join(dirname(file), m[1]!);
      if (!paths.has(next) && existsSync(next)) paths.set(next, [...path, relative(src, next)]);
    }
  }
  return paths;
}

const WORKERS = /\b(?:SqlStorage\w*|DurableObject\w*|ExecutionContext|KVNamespace|R2Bucket|D1Database)\b/;
const wrong = (entry: string) => [...reached(entry)].filter(([f]) => f === join(src, "adapter.ts") || WORKERS.test(code(f))).map(([, path]) => path.join(" > "));

test.each(["index.ts", "plugins.ts"])("%s reaches nothing that needs the Workers types", (entry) => {
  expect(wrong(entry)).toEqual([]);
});

test("the walk sees such a file: the Worker's entry has them", () => {
  expect(reached("index.ts").size).toBeGreaterThan(30);
  expect(wrong("worker.ts")).toEqual(expect.arrayContaining(["worker.ts", "worker.ts > adapter.ts"]));
});
