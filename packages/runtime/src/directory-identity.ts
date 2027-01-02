import { wellFormed } from "@freecorps/ember-server";

/** `_ember_rt_meta.rt_schema` of a directory DO: non-numeric, so pre-bucket code refuses it before any DDL (§2.1). */
export const DIR_MARKER = "dir";

/** A shard name's catalog identity (§2): `(kind, key)` of its `toWellFormed()` form. */
export function canonicalId(shard: string): [string, string] {
  const canon = wellFormed(shard);
  const colon = canon.indexOf(":");
  return [canon.slice(0, colon), canon.slice(colon + 1)];
}
