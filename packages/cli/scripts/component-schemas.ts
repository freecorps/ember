// The tables of every official component (and of an entry with tables of its own), as one app that mounts them all has them: what
// `test/component-rollback.test.ts` compares with those of the last release, and opens a shard with.
//
// Right after a release is published, record its tables (docs/RELEASING.md):
//   bun --conditions=@freecorps/ember-source packages/cli/scripts/component-schemas.ts <checkout of the release's tag, installed>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ComponentDefinition, IndexKind, SchemaManifest } from "@freecorps/ember-server";

export type Released = { version: string; manifest: SchemaManifest };
export const RELEASED = new URL("../test/fixtures/released-component-schemas.json", import.meta.url);

/**
 * Package, export, and the options it cannot be mounted without (or that give it more tables). `file`: of an entry whose
 * component has tables that the main one's has not; a release from before that entry is recorded without it. (The `/convex` of
 * rate-limit and migrations have their main entry's schema, and workpool's its component.)
 */
export const COMPONENTS: ReadonlyArray<readonly [pkg: string, name: string, options?: Record<string, unknown>, file?: string]> = [
  ["agent", "agent", { config: { search: true } }],
  ["agent", "agent", { name: "agentConvex", config: { search: true } }, "convex/component"],
  ["analytics", "analytics"],
  ["audit", "audit"],
  ["e2ee", "e2eeComponent"],
  ["email", "email"],
  ["expo-updates", "expoUpdates"],
  ["flags", "flags"],
  ["migrations", "migrations"],
  ["push", "pushComponent"],
  ["rate-limit", "rateLimit"],
  ["sentry", "sentry", { config: { projects: [{ id: "web", keys: ["pubkey0123456789"] }] } }],
  ["webhooks", "webhooks"],
  ["workflows", "workflows"],
  ["workpool", "workpool"],
];

/** Composed with the checkout's own server, so that each release describes its tables itself. */
export async function componentSchema(checkout: URL): Promise<{ manifest: SchemaManifest; indexKinds: ReadonlyMap<string, IndexKind> }> {
  const load = (path: string): Promise<unknown> => import(/* @vite-ignore */ new URL(`packages/${path}`, checkout).href);
  const { composeApp, defineApp, defineSchema } = (await load("server/src/index.ts")) as typeof import("@freecorps/ember-server");
  let app = defineApp();
  for (const [pkg, name, options, file = "component"] of COMPONENTS) {
    const path = `${pkg}/src/${file}.ts`;
    if (file !== "component" && !existsSync(new URL(`packages/${path}`, checkout))) continue;
    const component = ((await load(path)) as Record<string, ComponentDefinition>)[name];
    if (!component) throw new Error(`packages/${path} exports no ${name}`);
    app = app.use(component, options);
  }
  return composeApp({ schema: defineSchema({ tables: {} }), functions: {}, app }).schema;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error("Usage: component-schemas.ts <checkout of the release's tag, installed>");
  const checkout = pathToFileURL(`${path}/`);
  const { version } = JSON.parse(readFileSync(new URL("packages/server/package.json", checkout), "utf8")) as { version: string };
  const { tables, ...rest } = (await componentSchema(checkout)).manifest;
  const lines = Object.entries(tables).map(([name, t]) => `${JSON.stringify(name)}:${JSON.stringify(t)}`);
  // One line for a table: the next record shows which changed.
  writeFileSync(RELEASED, `{"version":${JSON.stringify(version)},"manifest":{${JSON.stringify(rest).slice(1, -1)},"tables":{\n${lines.join(",\n")}\n}}}\n`);
  console.log(`${version}: ${lines.length} tables`);
}
