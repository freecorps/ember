// Which shards an admin route opens (#1156). A stub's first call makes the Durable Object and its row in the shard catalog,
// both for good, so a name that is only a typo must not reach one. An app's own routes take the declared kinds alone; an
// operator also needs a shard of a kind that was taken out of the schema (to look at it, export it, delete it), and
// that one is known by its row in the catalog.
//
// **A catalog that cannot answer refuses nothing** (`null` below: a call that failed or took too long, a loss that the root
// reports, a table that moved). The operator may be there because something is broken, and the shard may exist: at worst an
// empty shard is made, as before, while a refusal would keep them out of data that is there.

import { bucketOf, DIR_PROTOCOL } from "@freecorps/ember-server";
import { dirLayoutOf, type DirAnswer, type DirOccupancyAnswer } from "./directory.ts";
import type { EmberEnv } from "./config.ts";
import { withTimeout } from "./directory-merge.ts";
import type { RevokeCatalog } from "./revoke-targets.ts";
import { isKnownShard, isValidShardName } from "./shard-name.ts";
import { dirStub, rootStub } from "./stubs.ts";

/** How long one call to the catalog may take before it counts as one that cannot answer. */
export const CATALOG_CALL_MS = 5_000;

/** The catalog's point lookups in the layout that this Worker knows. `gm`: the stub of `global:main`, which holds the older layout's table. */
export function shardCatalog(env: EmberEnv, gm: () => object): RevokeCatalog {
  const layout = dirLayoutOf(env);
  return {
    layout,
    async legacy(shards) {
      const r = await (gm() as { legacyHas(s: string[]): Promise<{ shards: string[] } | { moved: true }> }).legacyHas(shards);
      return "moved" in r ? "moved" : r.shards;
    },
    async bucket(b, shard) {
      const r = await (dirStub(env, b) as unknown as { dirGet(a: { b: number; shard: string }): Promise<DirAnswer<{ row: unknown }>> }).dirGet({ b, shard });
      if (!r.ok) throw new Error(`bucket ${b} refused dirGet: ${r.code} (${r.reason})`);
      return r.row !== null;
    },
    async occupancy(grp) {
      const occ = await (rootStub(env) as unknown as { dirOccupancy(a: unknown): Promise<DirOccupancyAnswer> }).dirOccupancy({ p: DIR_PROTOCOL, record: { layout: "buckets", n: layout!.n, incarnation: layout!.incarnation }, ns: "shards", grp, losses: true });
      if (!occ.ok) throw new Error(`the directory root refused: ${occ.code} (${occ.reason})`);
      return { lossy: occ.lossy === true, buckets: new Set(occ.buckets.filter(([, g]) => g === grp).map(([, , b]) => b)) };
    },
  };
}

/** Whether the catalog has `shard`, a valid name; null: it cannot say. Makes no object: a bucket is asked only when the root says that it has rows of the kind. */
export async function inCatalog(catalog: RevokeCatalog, shard: string, ms = CATALOG_CALL_MS): Promise<boolean | null> {
  const ask = <T>(p: Promise<T>) => withTimeout(p, ms, "the shard catalog");
  try {
    const { layout } = catalog;
    if (layout) {
      const { lossy, buckets } = await ask(catalog.occupancy(shard.slice(0, shard.indexOf(":"))));
      const b = bucketOf(shard, layout.n);
      if ((lossy || buckets.has(b)) && (await ask(catalog.bucket(b, shard)))) return true;
      if (lossy) return null;
    }
    // (With buckets: while `migrate` copies the older table, a row may still be only there. Once it moved, it has none.)
    const held = await ask(catalog.legacy([shard]));
    return held === "moved" ? (layout ? false : null) : held.includes(shard);
  } catch {
    return null;
  }
}

/** Why an admin route does not open `shard`; null: it does. `given`: what the request had in its place, for the message. */
export async function shardRefusal(kinds: ReadonlySet<string> | null, catalog: RevokeCatalog, shard: string, given: unknown = shard, ms = CATALOG_CALL_MS): Promise<string | null> {
  if (!isValidShardName(shard)) return `invalid shard ${JSON.stringify(given)}`;
  if (isKnownShard(kinds, shard) || (await inCatalog(catalog, shard, ms)) !== false) return null;
  return `no shard ${JSON.stringify(shard)}: the app declares no shard kind ${JSON.stringify(shard.slice(0, shard.indexOf(":")))}, and the shard catalog has no shard of that name`;
}
