// What starting the CLI loads. The published CLI is one file (`buildCli` in scripts/build.ts), so every static import
// of a package runs with every command, `ember --help` too, wherever it is in packages/cli: `await import("./x.ts")`
// puts off x.ts, not the packages x.ts imports. Better Auth is ~300 modules: only codegen loads it, and with import().
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "esbuild";
import { expect, it } from "vitest";
import { TMP } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "../../..");

/** Packages outside the repository that `entry` loads at start-up, each with the file that imports it. */
async function loadedAtStart(entry: string): Promise<Map<string, string>> {
  const { metafile } = await esbuild.build({
    entryPoints: [entry],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
    conditions: ["@freecorps/ember-source"],
    // Ember's own packages are followed to what they import; the rest is where the walk stops.
    plugins: [{ name: "npm-external", setup: (b) => void b.onResolve({ filter: /^[^./]/ }, (a) => (a.kind === "entry-point" || a.path.startsWith("@freecorps/") ? undefined : { path: a.path, external: true })) }],
  });
  const out = new Map<string, string>();
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    // The CLI's own files (the dashboard's too) are one file once built; the other packages stay as published.
    const inCli = (f: string) => /^(packages\/cli|apps)\//.test(f);
    for (const i of metafile.inputs[file]!.imports) {
      const own = inCli(file) && !i.external && inCli(i.path);
      if (i.kind !== "import-statement" && !own) continue;
      if (!i.external) visit(i.path);
      else if (!out.has(i.path)) out.set(i.path, file);
    }
  };
  visit(Object.values(metafile.outputs)[0]!.entryPoint!);
  return out;
}

const betterAuth = (loaded: Map<string, string>) => [...loaded].filter(([p]) => /^@?better-auth(\/|$)/.test(p)).map(([p, by]) => `${p} (${by})`);

it("no command of the published CLI loads Better Auth because of an import another one needs", async () => {
  const loaded = await loadedAtStart(resolve(ROOT, "packages/cli/src/index.ts"));
  expect([...loaded.keys()]).toEqual(expect.arrayContaining(["typescript", "esbuild"])); // the walk reaches packages
  expect(betterAuth(loaded)).toEqual([]);
}, 30_000);

it("the check sees a package's static import in a file that is itself loaded with import()", async () => {
  const dir = join(TMP, `startup-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, "main.ts"), 'export const run = () => import("./late.ts");\n');
    const from = async (entry: string) => {
      writeFileSync(join(dir, "late.ts"), `import { RESERVED_AUTH_TABLES } from "${entry}";\nexport const names = RESERVED_AUTH_TABLES;\n`);
      return betterAuth(await loadedAtStart(join(dir, "main.ts")));
    };
    expect(await from("@freecorps/ember-auth")).not.toEqual([]);
    expect(await from("@freecorps/ember-auth/reserved-tables")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
