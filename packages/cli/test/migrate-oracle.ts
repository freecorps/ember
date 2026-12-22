// The oracle of the codemod's access-check tests (#238): the app before and after the conversion, on a database that
// answers as Convex's (a Promise) or as Ember's (the value), and a service that says no. What the original refuses, the
// converted one has to refuse.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import ts from "typescript";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

export type Files = Record<string, string>;
let seq = 0;
/** The conversion of `a.ts` and the other modules of the case (`rules.ts`, `../shared/rules.ts`). */
export function migrateFiles(files: Files): MigrateResult {
  const dir = join(TMP, `migrate-oracle-${process.pid}-${seq++}`, "convex");
  for (const [f, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), code);
  }
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
type Handler = (ctx: unknown, args: unknown) => unknown;
/** What `see` of `a.ts` answers. `asked` gets what the service was asked; an error is its message. */
export async function see(files: Files, sync: boolean, asked: string[] = []): Promise<unknown> {
  const builder = (d: { handler: Handler } | Handler) => (typeof d === "function" ? d : d.handler);
  const fetch = (url: string) => (asked.push(url), Promise.resolve({ ok: false }));
  const loaded = new Map<string, Record<string, unknown>>();
  const packages: Record<string, unknown> = {
    // A package that is not installed: its calls have no type, and wait on the service.
    "acme-rules": { allowed: async (id: string) => (await fetch(id)).ok, check: async ({ id }: { id: string }) => (await fetch(id)).ok, assert: async (id: string) => { if (!(await fetch(id)).ok) throw new Error("denied"); } },
  };
  const load = (f: string): Record<string, unknown> => {
    const js = ts.transpileModule(files[f]!, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const exports: Record<string, unknown> = {};
    loaded.set(f, exports);
    const require = (m: string) => {
      const at = posix.join(posix.dirname(f), m).replace(/\.(ts|js)$/, "");
      const file = [`${at}.ts`, `${at}.js`].find((x) => files[x] !== undefined);
      return packages[m] ?? (file ? (loaded.get(file) ?? load(file)) : { query: builder, action: builder, mutation: builder });
    };
    new Function("exports", "require", "fetch", js)(exports, require, fetch);
    return exports;
  };
  const get = () => ({ _id: "x", open: true });
  try {
    return await (load("a.ts").see as Handler)({ db: { get: sync ? get : () => Promise.resolve(get()) } }, { id: "x", kind: "b", ids: ["x", "y"] });
  } catch (e) {
    return (e as Error).message;
  }
}
