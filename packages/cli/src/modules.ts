// Discovers the files of an `ember/` directory.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** Files with a special meaning; everything else (`*.ts`) is a function module. */
export const RESERVED = new Set(["schema", "crons", "auth.config", "http", "ember.config", "triggers", "import.config"]);
const MODULE_PATH = /^[A-Za-z0-9_\-]+(\/[A-Za-z0-9_\-]+)*$/;

export interface ProjectFiles {
  schema: string | null;
  crons: string | null;
  /** `ember/auth.config.ts`: Better Auth options (`defineAuth`) for this project's `Auth` DO. */
  authConfig: string | null;
  /** `ember/ember.config.ts`: `defineApp().use(component, ...)` (PLAN §12). */
  appConfig: string | null;
  /** `ember/http.ts`: `httpRouter()` with the app's HTTP routes. */
  http: string | null;
  /** `ember/triggers.ts`: `defineTriggers({...})`, per-table triggers run in the mutation's transaction. */
  triggers: string | null;
  /** `ember/import.config.ts`: `defineImport({...})`, how `ember import convex` routes a snapshot (CLI only). */
  importConfig: string | null;
  /** Module path (`dir/mod`) → absolute file. Sorted. */
  modules: Array<{ path: string; file: string }>;
}

export function findFile(dir: string, base: string): string | null {
  for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
    const p = join(dir, base + ext);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Whether `discover()` takes a file of the folder (its path, with `/`): any folder and file whose name does not say no. */
export const isDiscovered = (file: string): boolean => /\.(ts|tsx|js|mjs)$/.test(file) && !file.endsWith(".d.ts") && !hasDots(file) && file.split("/").every(isListed);
/** `a.test.ts`, `test.setup.ts`: no module, as in Convex (which deploys none with two dots), but for Ember's own configs. */
const hasDots = (file: string): boolean => /\.[^/]*\.[a-z]+$/.test(file) && !RESERVED.has(file.replace(/\.[a-z]+$/, ""));
/** What `discover()` leaves out in silence has no functions, or is a test. */
const REGISTERS = /^export\s+(?:default|const\s+[\w$]+\s*=)\s*(?:internal)?(?:query|mutation|action|Query|Mutation|Action|httpAction)\s*\(/m;
const isListed = (name: string): boolean => !(name.startsWith(".") || name.startsWith("_") || name === "node_modules");

export function discover(dir: string): ProjectFiles {
  if (!existsSync(dir)) throw new Error(`Functions directory ${dir} does not exist`);
  const modules: ProjectFiles["modules"] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (!isListed(name)) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        walk(p);
        continue;
      }
      const file = relative(dir, p).split(sep).join("/");
      const path = file.replace(/\.[a-z]+$/, "");
      if (!isDiscovered(file)) {
        // (Functions that nobody could call, and no error to say so.)
        if (/\.(ts|tsx|js|mjs)$/.test(name) && hasDots(file) && !/\.(test|spec|d)\.[a-z]+$/.test(name) && REGISTERS.test(readFileSync(p, "utf8")))
          throw new Error(`Bad module path "${path}": a file with two dots in its name is no module, and this one registers functions. Use letters, digits, "_" and "-"`);
        continue;
      }
      if (RESERVED.has(path)) continue;
      if (!MODULE_PATH.test(path)) throw new Error(`Bad module path "${path}": use letters, digits, "_" and "-"`);
      modules.push({ path, file: p });
    }
  };
  walk(dir);
  modules.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schema: findFile(dir, "schema"),
    crons: findFile(dir, "crons"),
    authConfig: findFile(dir, "auth.config"),
    appConfig: findFile(dir, "ember.config"),
    http: findFile(dir, "http"),
    triggers: findFile(dir, "triggers"),
    importConfig: findFile(dir, "import.config"),
    modules,
  };
}

/** A JS identifier for a module path. */
export const ident = (path: string, i: number) => `m${i}_${path.replace(/[^A-Za-z0-9_]/g, "_")}`;
