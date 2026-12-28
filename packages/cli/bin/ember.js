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

// Node keeps the compiled code of the CLI and of the packages it loads (TypeScript's 9 MB) for the next command, in its
// own folder (`node-compile-cache` in the temporary one, or NODE_COMPILE_CACHE) and by its own rules
// (NODE_DISABLE_COMPILE_CACHE=1 turns it off). When it cannot, it goes on without. Node before 22.8 has no such function,
// hence no import by name. Not from the sources, which change all the time.
if (!fromSource) {
  try {
    nodeModule.enableCompileCache?.();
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
