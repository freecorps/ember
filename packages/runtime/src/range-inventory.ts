// Read-only rollout diagnostic for single-v1 (#225). Keep creation and
// catalog recovery stopped for the whole pass. No page grants admission.
import { bucketOf, canEnableCatalog, compareCodePoints, sameDirLayout, validCatalogScope,
  type CatalogScope, type CreationKey } from "@freecorps/ember-server";
import type { RangePublications } from "./range-owner.ts";
import { rangeLogicalName } from "./ranges.ts";

export const inventoryLimit = 128;
export type InventoryRow = CreationKey | { shard: string; plan: "ordinary" };
export type InventoryPage = { scope: CatalogScope; after: string | null; rows: InventoryRow[] };
export type ReadInventory = (scope: CatalogScope, after: string | null) => Promise<InventoryPage>;

// A trusted inventory supplies every bucket, including empty ones. A bucket
// has one storage identity across all its enrolled kinds.
function inventoryPins(input: readonly CatalogScope[], publications: RangePublications) {
  const pins = input.map(pin => Object.freeze({ ...pin }));
  const first = pins[0];
  const kinds = new Map<string, Set<number>>();
  const storage = new Map<number, string>();
  for (const pin of pins) {
    if (!first || !validCatalogScope(pin) || pin.schema !== publications.schema ||
        !sameDirLayout(first, pin) || pin.environment !== first.environment ||
        (storage.has(pin.bucket) && storage.get(pin.bucket) !== pin.storage))
      throw new Error("Incompatible range inventory scope");
    storage.set(pin.bucket, pin.storage);
    const buckets = kinds.get(pin.kind) ?? new Set<number>();
    if (buckets.has(pin.bucket)) throw new Error("Duplicate range inventory bucket");
    buckets.add(pin.bucket);
    kinds.set(pin.kind, buckets);
  }
  if (!first || [...kinds.values()].some(buckets => buckets.size !== first.n))
    throw new Error("Incomplete range inventory buckets");
  for (const { pin } of publications.bindings())
    if (!kinds.has(pin.shard.split(":")[0]!)) throw new Error("Missing range inventory kind");
  return pins;
}

export async function inspectRangeCatalog(publications: RangePublications, input: readonly CatalogScope[], read: ReadInventory) {
  const pins = inventoryPins(input, publications);
  const pending = new Map<string, CreationKey>();
  for (const { pin } of publications.bindings()) pending.set(pin.shard, pin);
  const split = pending.size;
  let ordinary = 0, pages = 0;
  for (const pin of pins) {
    let after: string | null = null;
    for (;;) {
      const page: InventoryPage = await read(pin, after);
      if (!canEnableCatalog(pin, pin, page.scope) || page.after !== after ||
          !Array.isArray(page.rows) || page.rows.length > inventoryLimit)
        throw new Error("Wrong range inventory page");
      pages++;
      for (const row of page.rows) {
        const shard = rangeLogicalName(row.shard);
        if (!shard.startsWith(pin.kind + ":") || bucketOf(shard, pin.n) !== pin.bucket ||
            (after !== null && compareCodePoints(after, shard) >= 0))
          throw new Error("Unexpected range inventory order or bucket");
        after = shard;
        if (row.plan === "ordinary") {
          ordinary++;
          continue;
        }
        const expected = pending.get(shard);
        if (!expected || row.plan !== expected.plan || row.schema !== expected.schema || row.id !== expected.id)
          throw new Error("Unexpected range catalog claim");
        pending.delete(shard);
      }
      if (page.rows.length < inventoryLimit) break;
    }
  }
  if (pending.size) throw new Error("Missing range catalog claim");
  return { split, ordinary, pages };
}
