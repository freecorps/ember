// The one place the Auth DO's stub is made (`scripts/check-singletons.ts`). The Auth DO is a singleton (PLAN D16):
// when `@freecorps/ember-runtime` runs in the same isolate it publishes a count-only hook at
// `Symbol.for("ember.singletonStub")` (its singletons.ts). This package does not depend on the runtime, so it wraps
// the stub itself and, on each RPC, tells the hook `("auth", method)`: the hook never sees the stub, the arguments or
// the result, and what it returns is ignored, so nothing else in the isolate can read tokens off the calls or swap
// the stub (a forged `lookupSession`). Without the hook the calls are simply not counted.

const HOOK = Symbol.for("ember.singletonStub");

/** Property names that are never RPC methods: read through as they are, never counted. */
const NOT_RPC: ReadonlySet<string> = new Set(["then", "toJSON", "dup", ...Object.getOwnPropertyNames(Object.prototype)]);

/** Tells the runtime's hook (when there is one) about one RPC to the Auth DO. Never throws into the call. */
function count(method: string): void {
  const hook = (globalThis as unknown as Record<symbol, unknown>)[HOOK];
  if (typeof hook !== "function") return;
  try {
    (hook as (kind: "auth", method: string) => unknown)("auth", method);
  } catch {
    // a broken hook never breaks auth
  }
}

/**
 * Which Auth shard a stub reaches (docs/design/auth-sharding.md §2.1, #217 c): shard 0 is the existing object,
 * `idFromName(instance)`, and shard k > 0 is `idFromName(instance + ":" + k)`. Every shard is created with the same
 * location hint (D-c17), and none when there is none: without `at`, the stub is exactly today's.
 */
export interface AuthShardAt {
  shard?: number;
  locationHint?: string;
  /** Test observer (the internal `testShards` flag's `observeRpc`): each RPC's method, on this shard. */
  observe?: (method: string) => void;
}

/** The `idFromName` of Auth shard `shard` (§2.1). */
export const authShardName = (instance: string, shard: number): string => (shard === 0 ? instance : `${instance}:${shard}`);

const namespaceOf = (env: Record<string, unknown>, bindingName: string): DurableObjectNamespace => {
  const ns = env[bindingName] as DurableObjectNamespace | undefined;
  if (!ns) throw new Error(`auth: missing Durable Object binding ${bindingName}`);
  return ns;
};

/**
 * The Auth DO's own stub, not counted: what the public `stub()` of `emberAuth` / `emberAuthLazy` returns, since tests
 * and tools hand it to APIs that need the real `DurableObjectStub` (`evictDurableObject` refuses a Proxy). The
 * package's own RPCs (verify, handle, api, rotateKeys, admin) go through `authStub`.
 */
export function uncountedAuthStub<T>(env: Record<string, unknown>, bindingName: string, instance: string, at?: AuthShardAt): T {
  const ns = namespaceOf(env, bindingName);
  const id = ns.idFromName(authShardName(instance, at?.shard ?? 0));
  return (at?.locationHint ? ns.get(id, { locationHint: at.locationHint as DurableObjectLocationHint }) : ns.get(id)) as unknown as T;
}

/**
 * The shard index of the Auth DO `id` among N shards of `instance` (§2.1, the self-check): its name when the runtime
 * gives it (`ctx.id.name`), checked against the id, else the k whose `idFromName` equals it; null when it is none of
 * them (an object of another name).
 */
export function authShardIndexOf(env: Record<string, unknown>, bindingName: string, instance: string, id: DurableObjectId, n: number): number | null {
  const ns = namespaceOf(env, bindingName);
  const named = id.name === undefined ? undefined : id.name === instance ? 0 : id.name.startsWith(instance + ":") ? Number(id.name.slice(instance.length + 1)) : undefined;
  if (named !== undefined && Number.isInteger(named) && named >= 0 && named < n && ns.idFromName(authShardName(instance, named)).equals(id)) return named;
  for (let k = 0; k < n; k++) if (ns.idFromName(authShardName(instance, k)).equals(id)) return k;
  return null;
}

/**
 * The Auth DO's stub (binding `bindingName`, `idFromName(instance)`, or shard `at.shard`'s), its RPCs counted through the runtime's hook. A
 * method reads as a Proxy over the stub's own property (property access and pipelining reach the real stub; only
 * calling it counts), the same shape as the runtime's `countingProxy`.
 */
export function authStub<T>(env: Record<string, unknown>, bindingName: string, instance: string, at?: AuthShardAt): T {
  // Every shard's RPCs are counted, per operation, under the one `auth` kind (§12): at N > 1 they no longer name a
  // singleton, and the hook's `(kind, method)` contract does not change.
  const stub = uncountedAuthStub<object>(env, bindingName, instance, at);
  let methods: Map<string, unknown> | undefined;
  const outer: object = new Proxy(stub, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop);
      if (typeof prop !== "string" || typeof v !== "function" || NOT_RPC.has(prop)) return v;
      const cached = methods?.get(prop);
      if (cached) return cached;
      const method = new Proxy(v as (...a: unknown[]) => unknown, {
        apply(f, self, args) {
          count(prop);
          at?.observe?.(prop);
          return Reflect.apply(f, self === outer ? target : self, args);
        },
        get: (f, p) => Reflect.get(f, p),
      });
      (methods ??= new Map()).set(prop, method);
      return method;
    },
  });
  return outer as T;
}
