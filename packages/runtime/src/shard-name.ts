import type { ShardSpec } from "@freecorps/ember-values";

const SHARD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/;

export function isValidShardName(name: string): boolean {
  return SHARD_RE.test(name);
}

/** The shard kinds an app's schema declares; null when it lists none (then any kind is taken). */
export function knownShardKinds(manifest: { shards?: unknown }): ReadonlySet<string> | null {
  const s = manifest.shards;
  const kinds = new Set(Array.isArray(s) ? (s as string[]) : Object.keys(s ?? {}));
  return kinds.size ? kinds : null;
}

/** Whether `name` (a valid one) is of a kind in `kinds`, or `global`, which every app has. */
export const isKnownShard = (kinds: ReadonlySet<string> | null, name: string): boolean => kinds === null || name.startsWith("global:") || kinds.has(name.slice(0, name.indexOf(":")));

/**
 * The shard a `shard: { kind: "argName" }` function derives from its arguments: `<kind>:<value>` for a string, number,
 * bigint or boolean value, undefined without the argument (or without `fromArg`), null for any other value (an object,
 * an array: never coerced, the caller gets a 400). Private range queries also validate this argument when the caller names a shard.
 */
export function shardFromArg(spec: ShardSpec | undefined, args: Record<string, unknown>): string | undefined | null {
  if (spec?.fromArg === undefined) return undefined;
  const v = args[spec.fromArg];
  if (v === undefined) return undefined;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return `${spec.kind}:${String(v)}`;
  return null;
}
