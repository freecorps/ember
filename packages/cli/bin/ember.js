#!/usr/bin/env node
// Published package: runs the compiled dist/ on plain Node (>= 22).
// Monorepo checkout (src/ present, not shipped to npm): runs the TypeScript sources. Node then needs
// --experimental-transform-types (the sources use parameter properties, which strip-only mode rejects) and the
// "@freecorps/ember-source" export condition (workspace packages resolve to their sources, no build needed), so the
// launcher re-executes itself with both when they are missing (e.g. through `npx ember`). Bun only needs the condition.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import nodeModule from "node:module";
import { fileURLToPath } from "node:url";
import { compileCacheFolder } from "./compile-cache.js";

const SOURCE = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const CONDITION = "--conditions=@freecorps/ember-source";
const isBun = typeof globalThis.Bun !== "undefined";
const fromSource = existsSync(SOURCE);

if (fromSource) {
  const flags = isBun ? [CONDITION] : ["--experimental-transform-types", "--no-warnings=ExperimentalWarning", CONDITION];
  const missing = flags.filter((f) => !process.execArgv.includes(f));
  if (missing.some((f) => !f.startsWith("--no-warnings"))) {
    const r = spawnSync(process.execPath, [...process.execArgv, ...missing, fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      stdio: "inherit",
    });
    process.exit(r.status ?? (r.signal ? 1 : 0));
  }
}

// Node keeps the compiled code of the CLI and of the packages it loads (TypeScript's 9 MB) for the next command, in a folder
// of the user's own. NODE_COMPILE_CACHE is Node's variable for another folder: then it is on already. Not in CI, where the
// folder is empty each time and writing it is the only effect; not from the sources, which change all the time.
// Node before 22.8 has no such function, hence no import by name.
const { CI, NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE } = process.env;
if (!fromSource && nodeModule.enableCompileCache && !CI && !NODE_COMPILE_CACHE && !NODE_DISABLE_COMPILE_CACHE) {
  try {
    const folder = compileCacheFolder();
    if (folder) nodeModule.enableCompileCache(folder);
  } catch {
    // A command never fails for this.
  }
}

const { main } = fromSource ? await import("../src/main.ts") : await import("../dist/index.js");
main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`ember: ${err?.message ?? err}`);
    if (process.env.EMBER_DEBUG) console.error(err);
    process.exit(1);
  },
);
