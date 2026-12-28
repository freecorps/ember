// `_generated/e2ee.js` (contracts.md "E2EE"). It reads printed types with TypeScript, so `codegen` loads it when it runs.
import ts from "typescript";
import type { ObjectShape } from "@freecorps/ember-values";
import { e2eeClientManifest, returnTables, type E2eeClientManifest, type E2eeManifest } from "@freecorps/ember-server";
import type { EmberManifest } from "./index.ts";
import type { NamedType } from "./returnTypes.ts";

/**
 * `e2ee.js`: what the E2EE client plugin needs of the schema (`E2eeClientManifest`: the `.e2ee()` tables, the
 * `mutation({ e2ee })` functions of the app, not of its components, and the public queries whose return type names
 * a "required" table, with every `.e2ee()` table it names: from `returns:` or the type `returns` (name → printed
 * type) inferred, read through the `named` types it refers to as types (type references, not property names nor
 * literals), transitively: a query returning `Inbox` where `export type Inbox = { page: Doc<"t">[] }` lists `t`).
 * Data only, safe for clients; empty without `.e2ee()`. `header`: the first lines of every generated file.
 */
export function e2eeJs(header: string, manifest: EmberManifest, returns: ReadonlyMap<string, string> = new Map(), named: readonly NamedType[] = []): string {
  return `${header}// The E2EE client plugin's view of the schema (@freecorps/ember-e2ee/client: \`e2eeClient({ manifest: e2eeManifest })\`).
export const e2eeManifest = ${JSON.stringify(e2eeClientManifestOf(manifest, returns, named), null, 2)};
`;
}

/** The `E2eeClientManifest` that `e2ee.js` prints. */
export function e2eeClientManifestOf(manifest: EmberManifest, returns: ReadonlyMap<string, string> = new Map(), named: readonly NamedType[] = []): E2eeClientManifest {
  const tables = Object.fromEntries(Object.entries(manifest.schema.tables as Record<string, { idPrefix: string; document: ObjectShape; e2ee?: E2eeManifest }>).filter(([name]) => !name.includes("$")));
  const fns = manifest.functions.filter((f) => f.type === "mutation" && f.component === undefined && !f.name.startsWith("@"));
  const defs = new Map(named.map((n) => [n.name, n.text]));
  const queries = Object.fromEntries(
    manifest.functions.filter((f) => f.type === "query" && f.visibility === "public" && f.component === undefined && !f.name.startsWith("@")).map((f) => {
      const printed = f.returns ? undefined : returns.get(f.name);
      return [f.name, returnTables(f.returns, printed === undefined ? undefined : withNamed(printed, defs))];
    }),
  );
  return e2eeClientManifest(tables, fns, queries);
}
/** `printed` followed by the definitions of the named types it reaches (transitively, each once): what `returnTables` scans. */
function withNamed(printed: string, defs: ReadonlyMap<string, string>): string {
  if (!defs.size) return printed;
  const parts = [printed];
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i++)
    for (const w of typeRefs(parts[i]!)) {
      const t = defs.get(w);
      if (t === undefined || seen.has(w)) continue;
      seen.add(w);
      parts.push(t);
    }
  return parts.join("\n");
}
/** The names a type refers to as types (`TypeReference` nodes): not property names, string literals nor members. */
function typeRefs(text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) out.push(n.typeName.text);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile("refs.ts", `type _ = ${text};`, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return out;
}
