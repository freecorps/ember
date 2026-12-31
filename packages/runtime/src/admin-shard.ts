// Which shards an admin route opens (#1156). A stub's first call makes the Durable Object and its row in the shard catalog,
// both for good, so a name that is only a typo must not reach one. An app's own routes take the declared kinds alone; an
// operator also needs a shard of a kind that was taken out of the schema (to look at it, export it, delete it), and
// that one is known by its row in the catalog.
//
// **An operator can always get at a shard that exists**, so the catalog refuses a name only when it is sure (`false` below):
//
// - A catalog that cannot say refuses nothing (`null`): a call that failed or took too long, a table that moved, and a catalog that lost
//   rows once (`global:main` restored to an earlier time, a loss that the root recorded, acknowledged or not). A shard whose row went with
//   it writes it again only when it boots, which a refusal would prevent.
// - It can be sure and wrong: a shard whose registration never arrived. `?unlisted=1` opens any well-formed name ({@link UNLISTED_PARAM}),
//   and the refusal names it.

import { bucketOf, DIR_PROTOCOL } from "@freecorps/ember-server";
import { dirLayoutOf, type DirAnswer, type DirOccupancyAnswer } from "./directory.ts";
import type { EmberEnv } from "./config.ts";
import { withTimeout } from "./directory-merge.ts";
import { LEGACY_HAS_MAX, type RevokeCatalog } from "./revoke-targets.ts";
import { isKnownShard, isValidShardName } from "./shard-name.ts";
import { dirStub, rootStub } from "./stubs.ts";

/** How long one call to the catalog may take before it counts as one that cannot answer. */
export const CATALOG_CALL_MS = 5_000;
/** The query parameter (`=1`) with which an admin request opens a shard that the catalog does not list. */
export const UNLISTED_PARAM = "unlisted";

/** What `global:main`'s `legacyHas` answers. `restored`: it was restored to an earlier time once, so a row may be missing. */
export type LegacyHeld = { shards: string[]; restored?: true } | { moved: true };
/** The catalog as the admin routes ask it: like the revoke's, with what a missing row means. */
export interface ShardCatalog extends Pick<RevokeCatalog, "layout" | "bucket"> {
  held(shards: string[]): Promise<LegacyHeld>;
  /** `lost`: the root has recorded a loss at some time, acknowledged or not. */
  occupancy(grp: string): Promise<{ lossy: boolean; lost?: boolean; buckets: ReadonlySet<number> }>;
}

/** The catalog's point lookups in the layout that this Worker knows. `gm`: the stub of `global:main`, which holds the older layout's table. */
export function shardCatalog(env: EmberEnv, gm: () => object): ShardCatalog & RevokeCatalog {
  const layout = dirLayoutOf(env);
  const held = (shards: string[]) => (gm() as { legacyHas(s: string[]): Promise<LegacyHeld> }).legacyHas(shards);
  return {
    layout,
    held,
    async legacy(shards) {
      const r = await held(shards);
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
      return { lossy: occ.lossy === true, lost: occ.lost === true, buckets: new Set(occ.buckets.filter(([, g]) => g === grp).map(([, , b]) => b)) };
    },
  };
}

const kindOf = (shard: string) => shard.slice(0, shard.indexOf(":"));

/**
 * Whether the catalog has each of `shards`, valid names; null: it cannot say. Makes none of them. A bucket is asked when the root says that
 * it has rows of the kind, and, while a loss is not acknowledged, always: the root's list may lack it then.
 */
export async function inCatalog(catalog: ShardCatalog, shards: readonly string[], ms = CATALOG_CALL_MS): Promise<Map<string, boolean | null>> {
  const ask = <T>(call: () => Promise<T>): Promise<T | null> => withTimeout(Promise.resolve().then(call), ms, "the shard catalog").catch(() => null);
  const { layout } = catalog;
  const out = new Map<string, boolean | null>();
  let left = [...new Set(shards)];
  if (layout) {
    const kinds = new Map([...new Set(left.map(kindOf))].map((k) => [k, ask(() => catalog.occupancy(k))]));
    const said = await Promise.all(
      left.map(async (s) => {
        const occ = await kinds.get(kindOf(s))!;
        if (!occ) return null;
        const b = bucketOf(s, layout.n);
        const has = occ.lossy || occ.buckets.has(b) ? await ask(() => catalog.bucket(b, s)) : false;
        return has === false && (occ.lossy || occ.lost) ? null : has;
      }),
    );
    left.forEach((s, i) => out.set(s, said[i]!));
    // (While `migrate` copies the older table, a row may still be only there. Once it moved, it has none.)
    left = left.filter((s) => out.get(s) === false);
  }
  for (let i = 0; i < left.length; i += LEGACY_HAS_MAX) {
    const some = left.slice(i, i + LEGACY_HAS_MAX);
    const held = await ask(() => catalog.held(some));
    const absent = !held ? null : "moved" in held ? (layout ? false : null) : held.restored && !layout?.born ? null : false;
    const has = new Set(held && "shards" in held ? held.shards : []);
    for (const s of some) out.set(s, has.has(s) || absent);
  }
  return out;
}

/** Why an admin route does not open each of `shards`, by name; without the ones that it does open. */
export async function shardRefusals(kinds: ReadonlySet<string> | null, catalog: ShardCatalog, shards: readonly string[], ms = CATALOG_CALL_MS): Promise<Map<string, string>> {
  const out = new Map(shards.filter((s) => !isValidShardName(s)).map((s) => [s, `invalid shard ${JSON.stringify(s)}`]));
  for (const [s, has] of await inCatalog(catalog, shards.filter((x) => !out.has(x) && !isKnownShard(kinds, x)), ms))
    if (has === false)
      out.set(s, `no shard ${JSON.stringify(s)}: the app declares no shard kind ${JSON.stringify(kindOf(s))}, and the shard catalog does not list it. If it does exist, ${UNLISTED_PARAM}=1 in the query opens it (CLI: --unlisted; dashboard: "Open it anyway")`);
  return out;
}
