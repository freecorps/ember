// An app that uses the components with a `/convex` entry (#239), for the tests of `ember migrate convex` on it.
import { anyApi, type AppDefinition, type GenericShards, type GenericTables, type SchemaDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll } from "vitest";
import { migrateConvex, verifyMigration } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `migrate-components-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

export const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  loans: defineTable({ book: v.string(), reader: v.string(), late: v.optional(v.boolean()) }),
  notes: defineTable({ text: v.string() }),
});
`;
export const CONFIG = `import { defineApp } from "convex/server";
import workpool from "@convex-dev/workpool/convex.config";
import rateLimiter from "@convex-dev/rate-limiter/convex.config";
import migrations from "@convex-dev/migrations/convex.config.js";
import agent from "@convex-dev/agent/convex.config";

const app = defineApp();
app.use(workpool, { name: "noticePool" });
app.use(workpool, { name: "scanPool" });
app.use(rateLimiter);
app.use(migrations);
app.use(agent);

export default app;
`;

/** Converts an app of the files given. */
export function convert(name: string, files: Record<string, string>, config: string | null = CONFIG) {
  const dir = join(root, name);
  const all: Record<string, string> = {
    "convex/schema.ts": SCHEMA,
    ...(config === null ? {} : { "convex/convex.config.ts": config }),
    "ember.json": JSON.stringify({ project: "library", compatibilityDate: "2026-10-01", environments: { prod: {} } }),
    ...Object.fromEntries(Object.entries(files).map(([f, text]) => [`convex/${f}`, text])),
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  const manual = r.findings.filter((f) => f.severity === "manual").map((f) => `${f.file}:${f.line} ${f.code}: ${f.message}`);
  const review = r.findings.filter((f) => f.severity === "review" && f.code !== "component-entry").map((f) => `${f.file}:${f.line} ${f.code}: ${f.message}`);
  return { r, dir, manual, review, out: (f: string) => r.outputs[f] ?? "" };
}
/** Codegen, and the type check against the entries' own sources. */
export const check = (dir: string) => verifyMigration(join(dir, "ember"), { root: dir, compilerOptions: { customConditions: ["@freecorps/ember-source"] } });
export async function load(dir: string, modules: readonly string[]) {
  const from = async (f: string) => (await import(pathToFileURL(join(dir, "ember", f)).href)) as Record<string, unknown>;
  return emberTest({
    schema: (await from("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>,
    app: (await from("ember.config.ts")).default as AppDefinition,
    modules: Object.fromEntries(await Promise.all(modules.map(async (m) => [m, await from(`${m}.ts`)] as const))),
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const api = anyApi as any;
