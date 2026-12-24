// How a call without a shard runs on Ember. Internal.
import { getFunctionName, getFunctionShard, type AnyFunctionReference, type OptimisticLocalStore as EmberStore } from "@freecorps/ember-client";
import { wire } from "./copy.ts";
import type { OptimisticLocalStore } from "./types.ts";

/** The shard of the functions that name none. */
interface Home {
  readonly defaultShard: string;
}
const kindOf = (shard: string) => shard.slice(0, shard.indexOf(":"));

/** The function routes itself, by an argument or by a claim of the token. */
const routed = (ref: AnyFunctionReference) => {
  const spec = getFunctionShard(ref);
  return spec?.fromArg !== undefined || spec?.fromClaim !== undefined;
};

/** `ref`, unless its caller has to name the shard: none of Convex's calls has a place for it. (`CallableHere`, at run time.) */
export function refHere<F>(home: Home, ref: F): F {
  const f = ref as AnyFunctionReference;
  const kind = getFunctionShard(f)?.kind;
  if (kind !== undefined && !routed(f) && kind !== kindOf(home.defaultShard))
    throw new Error(`${getFunctionName(f)} runs in "${kind}" shards: call it with { shard: "${kind}:<key>" } through the hook of @freecorps/ember-react, or client.ember`);
  return ref;
}

/**
 * What an optimistic update of Convex's sees. A query that names no shard is the default shard's, whatever the shard
 * the mutation runs in (Ember's own store would look for it there).
 */
export function storeOf(home: Home, store: EmberStore): OptimisticLocalStore {
  const at = (ref: AnyFunctionReference) => (routed(ref) ? undefined : { shard: home.defaultShard });
  const s = store as unknown as Record<keyof OptimisticLocalStore, (...x: unknown[]) => unknown>;
  const own = {
    getQuery: (ref: AnyFunctionReference, args?: unknown) => s.getQuery(ref, wire(args ?? {}), at(ref)),
    getAllQueries: (ref: AnyFunctionReference) => s.getAllQueries(ref, at(ref)),
    setQuery: (ref: AnyFunctionReference, args: unknown, value: unknown) => void s.setQuery(ref, wire(args), value, at(ref)),
  };
  return own as unknown as OptimisticLocalStore;
}
