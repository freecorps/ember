import { REPLICATED_SOURCE, resolveLocationHint } from "@freecorps/ember-server";
import { getEmberConfig, type EmberEnv } from "./config.ts";
import type { SchemaManifest } from "./engine-types.ts";
import type { Shard } from "./shard.ts";
import { countedStub } from "./singletons.ts";
import { DIR_ROOT, dirName, dirRoleName, type DirRole } from "./directory.ts";
import { rangeDirectoryName, rangeOwnerName } from "./ranges.ts";
import type { RangePeer } from "./range-rpc.ts";
import type { System } from "./system.ts";

/**
 * Location hint for a shard's Durable Object (PLAN §5), first that gives one: the Worker's `locationHint(shard)`
 * (`createEmberWorker`), then `defineShard(..., { locationHint })` of the shard's kind in the schema manifest (a hint,
 * or one read from the key: `{ fromKey: true }`), then the Worker's `EMBER_LOCATION_HINT` (ember.json
 * `locationHint`). Only used when the object is first created (Cloudflare ignores hints for existing objects).
 */
export function locationHintFor(manifest: Pick<SchemaManifest, "shards">, env: EmberEnv, shard: string): string | undefined {
  const byCode = workerHint(shard);
  if (byCode) return byCode;
  const colon = shard.indexOf(":");
  const kind = shard.slice(0, colon);
  const shards = manifest.shards as unknown;
  const own =
    shards && typeof shards === "object" && !Array.isArray(shards)
      ? (shards as Record<string, { locationHint?: unknown } | undefined>)[kind]?.locationHint
      : undefined;
  const resolved = resolveLocationHint(own, shard.slice(colon + 1));
  if (resolved) return resolved;
  const fallback = env.EMBER_LOCATION_HINT;
  return typeof fallback === "string" && fallback ? fallback : undefined;
}

/** The Worker's own rule (`EmberConfig.locationHint`), when a config is registered and has one. */
function workerHint(shard: string): string | undefined {
  let rule: ((shard: string) => string | undefined) | undefined;
  try {
    rule = getEmberConfig().locationHint;
  } catch {
    return undefined; // no createEmberWorker in this isolate (a bare stub in tests or tools)
  }
  const hint = rule?.(shard);
  return typeof hint === "string" && hint ? hint : undefined;
}

/**
 * `@freecorps/ember-runtime`'s public `shardStub`: the native Durable Object stub, uncounted for every shard, as before
 * #221, so it stays usable where workerd wants a native stub (`evictDurableObject`, `runInDurableObject`). Like Auth's
 * public `stub()`, it is app code's way in, not the runtime's: `lint:singletons` refuses it inside packages/*\/src
 * (the runtime calls `shardStub` below).
 */
export function nativeShardStub(env: EmberEnv, manifest: Pick<SchemaManifest, "shards">, shard: string): DurableObjectStub<Shard> {
  const hint = locationHintFor(manifest, env, shard);
  const id = env.SHARD.idFromName(shard);
  return (hint ? env.SHARD.get(id, { locationHint: hint as DurableObjectLocationHint }) : env.SHARD.get(id)) as unknown as DurableObjectStub<Shard>;
}

/**
 * A shard's Durable Object stub, as the runtime makes it. `global:main` is a singleton (PLAN D16): its stub counts
 * every RPC made through it (singletons.ts), whether the name was written as `REPLICATED_SOURCE` or reached by routing
 * (`ctx.onShard`, a function routed to the global shard).
 */
export function shardStub(env: EmberEnv, manifest: Pick<SchemaManifest, "shards">, shard: string): DurableObjectStub<Shard> {
  const stub = nativeShardStub(env, manifest, shard);
  return shard === REPLICATED_SOURCE ? countedStub(stub, "global") : stub;
}

// Internal #225 transport. The caller supplies a private namespace and an admitted
// logical target. Never pass a physical name to the application's location rule.
export type RangeTarget = string | Parameters<typeof rangeOwnerName>[0];
export interface RangeNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions): RangePeer;
}

export function rangeAddress(namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget) {
  const name = typeof target === "string" ? rangeDirectoryName(target) : rangeOwnerName(target);
  return { name, id: namespace.idFromName(name) };
}

export function rangeStub(env: EmberEnv, manifest: Pick<SchemaManifest, "shards">,
  namespace: RangeNamespace, target: RangeTarget, expected: string) {
  const { name, id } = rangeAddress(namespace, target);
  if (name !== expected) throw new Error("Wrong range stub destination");
  const hint = locationHintFor(manifest, env, typeof target === "string" ? target : target.shard);
  return hint ? namespace.get(id, { locationHint: hint as DurableObjectLocationHint }) : namespace.get(id);
}

/** On a cold boot the id may have no name. Its namespace and physical id still have to match. */
export function checkedRangeName(namespace: Pick<RangeNamespace, "idFromName">, actual: DurableObjectId, target: RangeTarget) {
  const { name, id } = rangeAddress(namespace, target);
  if (!id.equals(actual) || (actual.name !== undefined && actual.name !== name))
    throw new Error("Wrong range object identity");
  return name;
}

/** The Auth DO's binding and instance name (`@freecorps/ember-auth`'s `binding` / `instance`; defaults AUTH, "auth"). */
export interface AuthStubOptions {
  binding?: string;
  instance?: string;
}

/** A Durable Object namespace, or null when `v` is not one (absent, a plain var, another kind of binding). */
function namespaceOf(v: unknown): DurableObjectNamespace | null {
  const ns = v as { get?: unknown; idFromName?: unknown } | null | undefined;
  return ns && typeof ns.get === "function" && typeof ns.idFromName === "function" ? (v as DurableObjectNamespace) : null;
}

/** Whether the Worker has the System DO's binding (no stub made, nothing counted). */
export function hasSystemBinding(env: EmberEnv): boolean {
  return namespaceOf(env.SYSTEM) !== null;
}

/**
 * The one way to a singleton Durable Object (PLAN D16, `scripts/check-singletons.ts`): `global:main`, the System DO
 * (crons, restore journal), the Auth DO, or the shard catalog's directory root (`rootStub`). Every RPC through the stub
 * is counted (singletons.ts). null when the Worker has no such binding, or the name is bound to something that is not a
 * Durable Object namespace (System, Auth).
 */
export function singletonStub(env: EmberEnv, kind: "global", manifest: Pick<SchemaManifest, "shards">): DurableObjectStub<Shard>;
export function singletonStub(env: EmberEnv, kind: "root"): DurableObjectStub<Shard>;
export function singletonStub(env: EmberEnv, kind: "system"): DurableObjectStub<System> | null;
export function singletonStub<T extends object = DurableObjectStub>(env: EmberEnv, kind: "auth", o?: AuthStubOptions): T | null;
export function singletonStub(env: EmberEnv, kind: "global" | "system" | "auth" | "root", o?: Pick<SchemaManifest, "shards"> | AuthStubOptions): object | null {
  if (kind === "global") return shardStub(env, o as Pick<SchemaManifest, "shards">, REPLICATED_SOURCE);
  if (kind === "root") return countedStub(env.SHARD.get(env.SHARD.idFromName(DIR_ROOT)) as unknown as DurableObjectStub<Shard>, "root");
  if (kind === "system") {
    const ns = namespaceOf(env.SYSTEM);
    return ns ? countedStub(ns.get(ns.idFromName("system")) as unknown as DurableObjectStub<System>, "system") : null;
  }
  const a = (o ?? {}) as AuthStubOptions;
  const ns = namespaceOf(env[a.binding ?? "AUTH"]);
  return ns ? countedStub(ns.get(ns.idFromName(a.instance ?? "auth")), "auth") : null;
}

/**
 * A bucket of the shard catalog, `_dir:<b>` (docs/design/catalog.md C1, #218): a `Shard` instance reached by name,
 * never with a location hint. Not a singleton (one per bucket, 1/N of the traffic), so not counted.
 */
export function dirStub(env: EmberEnv, b: number): DurableObjectStub<Shard> {
  return env.SHARD.get(env.SHARD.idFromName(dirName(b))) as unknown as DurableObjectStub<Shard>;
}

/** An index bucket, `_dir:gidx:<b>` (docs/design/routing.md §3.2): as `dirStub`, no singleton and no location hint. */
export function gidxStub(env: EmberEnv, b: number): DurableObjectStub<Shard> {
  return env.SHARD.get(env.SHARD.idFromName(dirRoleName({ kind: "gidx", b }))) as unknown as DurableObjectStub<Shard>;
}

/** The shard catalog's directory root, `_dir:root` (catalog C1): a singleton, every RPC counted under `root`. */
export function rootStub(env: EmberEnv): DurableObjectStub<Shard> {
  return singletonStub(env, "root");
}

/**
 * Whether `id` is the Durable Object of the directory role `role` (catalog §2.1 rule 3): a deferred boot (no
 * `ctx.id.name`, empty storage) takes a role only from a call whose target passes `idFromName(<name>).equals(id)`.
 */
export function isDirectoryId(env: EmberEnv, id: DurableObjectId, role: DirRole): boolean {
  return env.SHARD.idFromName(dirRoleName(role)).equals(id);
}

/** Whether `id` is the Durable Object of the shard named `shard` (local: no stub, no RPC). */
export function isShardId(env: EmberEnv, id: DurableObjectId, shard: string): boolean {
  return env.SHARD.idFromName(shard).equals(id);
}

/**
 * The scope of the replicated tables' Cache API entries (#220 D-r8): the id of `global:main` in this deployment's Shard
 * namespace, unique to the namespace and computed locally (no stub, no RPC). Two apps whose Durable Objects share a
 * colo's cache never read each other's head.
 */
export function replicasCacheScope(env: EmberEnv): string {
  return env.SHARD.idFromName(REPLICATED_SOURCE).toString();
}
