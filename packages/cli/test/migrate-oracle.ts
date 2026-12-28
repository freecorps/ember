// The oracle of the codemod's access-check tests (#238): the app before the conversion on a database that answers as
// Convex's (a Promise), and after it on Ember's own engine, with a service that says no. What the original refuses, the
// converted one has to refuse: by its own answer, or because the run fails (`AsyncHandler`).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import * as server from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import ts from "typescript";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";
import { transpiled } from "./transpiled.ts";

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
type Builder = (d: { handler: Handler } | Handler) => unknown;
type Module = Record<string, unknown>;

/** The modules of the case, with these builders and a service that says no. `asked` gets what the service was asked. */
function load(files: Files, builders: Record<"query" | "mutation" | "action", Builder>, asked: string[]): Module {
  const fetch = (url: string) => (asked.push(url), Promise.resolve({ ok: false }));
  const loaded = new Map<string, Module>();
  const packages: Record<string, unknown> = {
    "@freecorps/ember-server": server,
    // A package that is not installed: its calls have no type, and wait on the service.
    "made-rules": { made: { visible: async (_ctx: unknown, id: string) => (await fetch(id)).ok } },
    "acme-rules": { allowed: async (id: string) => (await fetch(id)).ok, check: async ({ id }: { id: string }) => (await fetch(id)).ok, assert: async (id: string) => { if (!(await fetch(id)).ok) throw new Error("denied"); } },
  };
  const file = (f: string): Module => {
    const js = transpiled(files[f]!, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true });
    const exports: Module = {};
    loaded.set(f, exports);
    const require = (m: string) => {
      const at = posix.join(posix.dirname(f), m).replace(/\.(ts|js)$/, "");
      const to = [`${at}.ts`, `${at}.js`].find((x) => files[x] !== undefined);
      return packages[m] ?? (to ? (loaded.get(to) ?? file(to)) : builders);
    };
    new Function("exports", "require", "fetch", js)(exports, require, fetch);
    return exports;
  };
  return file("a.ts");
}
const plain: Builder = (d) => (typeof d === "function" ? d : d.handler);
const answer = async (run: () => unknown): Promise<unknown> => {
  try {
    return await run();
  } catch (e) {
    const { code, message } = e as Error & { code?: string };
    return code && code !== "Error" ? code : message;
  }
};

/** What `see` (or the action `act`) of `a.ts` answers on Convex: every call of `ctx` gives a Promise, and nobody is signed in. An error is its message. */
export async function onConvex(files: Files, asked: string[] = [], fn: "see" | "act" = "see"): Promise<unknown> {
  const item = async (id: string) => ({ _id: id, open: true });
  return answer(() => (load(files, { query: plain, mutation: plain, action: plain }, asked)[fn] as Handler)({ db: { get: item }, auth: { getUserIdentity: async () => null } }, { id: "x", kind: "b", ids: ["x", "y"] }));
}
const schema = server.defineSchema({ tables: { items: server.defineTable({ open: server.v.boolean() }) } });
/** What it answers on Ember's engine; an error is its code (`AsyncHandler`: the run was refused), or its message. */
export async function onEmber(files: Files, asked: string[] = [], fn: "see" | "act" = "see"): Promise<unknown> {
  const on = (make: (d: { args: Record<string, never>; handler: Handler }) => unknown): Builder => (d) => make({ args: ARGS, handler: plain(d) as Handler });
  const ARGS = { id: server.v.any(), kind: server.v.any(), ids: server.v.any() } as unknown as Record<string, never>;
  return answer(async () => {
    const a = load(files, { query: on(server.queryGeneric as never), mutation: on(server.mutationGeneric as never), action: on(server.actionGeneric as never) }, asked);
    const t = emberTest({ schema, modules: { a } as never });
    const [id, other] = await t.run((ctx) => [ctx.db.insert("items", { open: true }), ctx.db.insert("items", { open: true })]);
    const args = { id, kind: "b", ids: [id, other] };
    return await (fn === "see" ? t.query(server.unsafeRef("a:see"), args) : t.action(server.unsafeRef("a:act"), args));
  });
}
/**
 * What every exported function of `a.ts` answers when it is called as it is: on a `ctx` that gives Promises (`on: "convex"`)
 * or, as a query's in Ember, values. For code in a function that stays async, which the engine would refuse whole.
 */
export async function answers(files: Files, on: "convex" | "ember", user: string | null): Promise<Record<string, unknown>> {
  const is = user && { subject: user };
  const ctx = { auth: { getUserIdentity: () => (on === "convex" ? Promise.resolve(is) : is) } };
  const got: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(load(files, { query: plain, mutation: plain, action: plain }, []))) got[name] = await answer(() => (fn as Handler)(ctx, {}));
  return got;
}
