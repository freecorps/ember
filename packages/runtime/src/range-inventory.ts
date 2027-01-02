// Read-only rollout diagnostic for single-v1 (#225). Keep creation and
// catalog recovery stopped for the whole pass. No page grants admission.
import { bucketOf, canEnableCatalog, compareCodePoints, sameDirLayout, validCatalogScope,
  type CatalogScope, type CreationKey, type DirLayoutRecord } from "@freecorps/ember-server";
import type { RangePublications } from "./range-owner.ts";
import { rangeLogicalName } from "./ranges.ts";

export const inventoryLimit = 128;
export type InventoryRow = CreationKey | { shard: string; plan: "ordinary" };
export type InventoryRoot = {
  id: string;
  read(kind: string): Promise<{ id: string; record: DirLayoutRecord; kind: string; buckets: number[] }>;
};
export type InventoryPage = { root: string; held: boolean; scope: CatalogScope; after: string | null; rows: InventoryRow[] };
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
  return { pins, kinds: kinds.keys(), first };
}

export async function inspectRangeCatalog(publications: RangePublications, input: readonly CatalogScope[],
  read: ReadInventory, root: InventoryRoot) {
  const { pins, kinds, first } = inventoryPins(input, publications);
  const id = root.id;
  if (typeof id !== "string" || !id) throw new Error("Missing range inventory root");
  // The root may have committed a pair before a bucket crashed. Only the
  // other direction hides a local hold from logical shard listing.
  const occupied = new Map<string, Set<number>>();
  for (const kind of kinds) {
    const snapshot = await root.read(kind);
    if (snapshot.id !== id || snapshot.kind !== kind || !sameDirLayout(first, snapshot.record) ||
        !Array.isArray(snapshot.buckets) || snapshot.buckets.length > first.n)
      throw new Error("Wrong range inventory root");
    const buckets = new Set<number>();
    for (const b of snapshot.buckets) {
      if (!Number.isInteger(b) || b < 0 || b >= first.n || buckets.has(b))
        throw new Error("Invalid range occupancy");
      buckets.add(b);
    }
    occupied.set(kind, buckets);
  }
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
      if (page.root !== id || typeof page.held !== "boolean" || ((after !== null || page.rows.length > 0) && !page.held))
        throw new Error("Wrong range inventory bucket evidence");
      if (page.held && !occupied.get(pin.kind)!.has(pin.bucket))
        throw new Error("Missing range root occupancy");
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
