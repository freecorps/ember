// The database of a new shard. The first shard of a schema migrates, as on a deploy; its bytes are kept, and later shards of
// that schema in this process start from them: the DDL of some hundred tables takes half a second, a copy a millisecond.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SchemaDefinition } from "@freecorps/ember-server";

/** What the templates of a process may take together. The least recently used go first; one that is larger is not kept. */
export const TEMPLATE_BYTES = 64 * 2 ** 20;
const templates = new Map<string, Uint8Array>();
let kept = 0;

/** An index kind is code, which may make other tables for the same manifest: it counts by identity. */
const kindIds = new WeakMap<object, number>();
let lastKind = 0;
const kindId = (kind: object): number => {
  if (!kindIds.has(kind)) kindIds.set(kind, ++lastKind);
  return kindIds.get(kind)!;
};

const hashes = new WeakMap<SchemaDefinition, string>();

/**
 * All that the migration of an empty shard depends on: not the clock (test/template.test.ts), and the shard's name only where it has
 * tables of its kind (`.shard()`), whose index keys leave that name's key out. The manifest as it is stored, since schemas with the same
 * hash may have their tables in another order.
 */
export function templateKey(schema: SchemaDefinition, shard: string): string {
  let hash = hashes.get(schema);
  if (hash === undefined) {
    const kinds = [...schema.indexKinds].map(([name, kind]) => [name, kindId(kind)]);
    hashes.set(schema, (hash = createHash("sha256").update(JSON.stringify([kinds, schema.privateSql ?? null, schema.manifest])).digest("hex")));
  }
  const own = Object.values(schema.manifest.tables).some((t) => t.shard && shard.startsWith(`${t.shard.name}:`)) ? shard : "";
  return `${hash} ${own}`;
}

/** Makes `db`, still empty, the database of a migrated shard. False: there is no template, and the shard has to migrate. */
export function fromTemplate(db: DatabaseSync, key: string): boolean {
  const bytes = templates.get(key);
  if (!bytes) return false;
  templates.delete(key);
  templates.set(key, bytes);
  db.deserialize(bytes);
  return true;
}

/** Keeps `db`, just migrated and with nothing else in it, for the next shards. Not on Node 22, which cannot copy one. */
export function keepTemplate(db: DatabaseSync, key: string): void {
  if (typeof db.serialize !== "function" || typeof db.deserialize !== "function") return;
  const bytes = db.serialize();
  if (bytes.byteLength > TEMPLATE_BYTES) return;
  kept += bytes.byteLength - (templates.get(key)?.byteLength ?? 0);
  templates.set(key, bytes);
  for (const [old, { byteLength }] of templates) {
    if (kept <= TEMPLATE_BYTES) break;
    templates.delete(old);
    kept -= byteLength;
  }
}

/** For the tests of this file. */
export const templateStats = () => ({ count: templates.size, bytes: kept });

/**
 * As many bytes as `db` takes, for the harness to hold as long as it holds `db`. V8 does not count SQLite's memory, so it saw
 * no reason to collect the harnesses of the tests that are over, which nobody closes: some gigabytes after some hundred tests.
 * It counts these, and nothing is ever written there, so the system gives them no memory.
 */
export function weightOf(db: DatabaseSync): ArrayBuffer {
  const { n } = db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as { n: number };
  return new ArrayBuffer(n);
}
