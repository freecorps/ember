// Fingerprints of every schema in the repo that does not use `.e2ee()`: the manifest hash and the DDL of an empty
// database in each storage format. `schema-fingerprints.json` was written from `main` before `.e2ee()` existed
// (docs/design/e2ee.md §11.2 PR 2: "apps without .e2ee() keep exactly the same schema hash and DDL"); the test
// recomputes them. Regenerate only on purpose: `EMBER_UPDATE_FINGERPRINTS=1 bun run test schema-fingerprints`.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { compileSchema, sha256Hex, type SchemaDefinition } from "@freecorps/ember-server";

type AnySchema = SchemaDefinition<any, any>;
export type Fingerprint = { hash: string; classic: string; compact2: string; compact3: string };

/** Loaded by path (outside this package's TypeScript project: other workspaces' sources). */
const load = (path: string): Promise<Record<string, unknown>> => import(/* @vite-ignore */ new URL(path, import.meta.url).href);
const isSchema = (x: unknown): x is AnySchema => typeof x === "object" && x !== null && "manifest" in x && "indexKinds" in x;

/**
 * An example's schema, loaded from a copy of its `ember/`: one with a due index imports `internal` from `_generated`,
 * which is not committed and may be left over from another run. In the copy it is the server's `anyApi`, the same
 * references without codegen.
 */
async function exampleSchema(app: string): Promise<unknown> {
  const dir = new URL(`./.tmp/fingerprints-${app}-${process.pid}/`, import.meta.url);
  rmSync(dir, { recursive: true, force: true }); // what a killed run with the same pid left
  try {
    cpSync(new URL(`../../../examples/${app}/ember/`, import.meta.url), dir, { recursive: true, filter: (f) => basename(f) !== "_generated" });
    mkdirSync(new URL("_generated/", dir));
    writeFileSync(new URL("_generated/api.ts", dir), 'export { anyApi as api, anyApi as internal } from "@freecorps/ember-server";\n');
    return (await load(new URL("schema.ts", dir).href)).default;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every schema: the examples' apps, the server fixtures, the email schema and each official component's schema. */
export async function schemas(): Promise<Record<string, AnySchema>> {
  const out: Record<string, AnySchema> = {};
  const add = (name: string, x: unknown) => {
    if (!isSchema(x)) throw new Error(`${name}: not a schema`);
    out[name] = x;
  };
  for (const app of ["chat", "email-lite", "files-auth-jobs", "todo"]) add(`examples/${app}`, await exampleSchema(app));
  add("apps/example-expo", (await load("../../../apps/example-expo/ember/schema.ts")).default);
  add("server/test/fixtures", (await load("../../server/test/fixtures.ts")).schema);
  add("email", (await load("../../email/src/schema.ts")).emailSchema);
  const components: Array<[string, string]> = [
    ["agent", "agent"],
    ["analytics", "analytics"],
    ["audit", "audit"],
    ["flags", "flags"],
    ["migrations", "migrations"],
    ["expo-updates", "expoUpdates"],
    ["rate-limit", "rateLimit"],
    ["push", "pushComponent"],
    ["sentry", "sentry"],
    ["workpool", "workpool"],
    ["webhooks", "webhooks"],
    ["workflows", "workflows"],
  ];
  for (const [pkg, name] of components) {
    const mod = (await load(`../../${pkg}/src/component.ts`)) as Record<string, { schema?: unknown } | undefined>;
    add(`components/${pkg}`, mod[name]?.schema);
  }
  return out;
}

const ddlHash = (s: AnySchema, compact: false | 2 | 3) => sha256Hex(compileSchema(s.manifest, s.indexKinds, compact).join(";\n"));

export function fingerprint(s: AnySchema): Fingerprint {
  return { hash: s.manifest.hash, classic: ddlHash(s, false), compact2: ddlHash(s, 2), compact3: ddlHash(s, 3) };
}
