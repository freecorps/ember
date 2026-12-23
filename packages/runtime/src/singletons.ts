// Singleton guard (PLAN D16, #221): every RPC to a singleton Durable Object (`global:main`, `System`, `Auth`) is
// counted, per operation and per isolate. A request routed to a non-global shard makes no such call in steady state;
// `test/singleton-guard.test.ts` holds the runtime to it and `scripts/check-singletons.ts` keeps every singleton stub
// behind `singletonStub` / `shardStub` (stubs.ts), which hand out the counting stubs made here.
//
// - Counting: a singleton stub is a Proxy whose RPC methods (and `fetch`) increment the counters when called. Creating
//   a stub or reading a property counts nothing: a method comes back as a Proxy over the stub's own property, whose
//   `apply` counts, so property access and promise pipelining (`stub.method.prop`) reach the real stub untouched.
//   Names that are not RPCs (`then`, `toJSON`, `dup`, `Object.prototype`'s: `toString`, `valueOf`, `constructor`, ...)
//   and symbols (`Symbol.dispose`) are passed through as they are. The RPC promise is returned as is. Not counted (no
//   code here does either): a call through a pipelined property (`stub.method.prop()`) and a call on a pipelined
//   result (`stub.m().x()`), each a further RPC to the same object.
// - Per operation: one AsyncLocalStorage scope per entry point, opened by the Worker (each `fetch`, each queue
//   message, `scheduled`, `email`) and by the Shard (each RPC method, WebSocket event and alarm turn:
//   `scopeEntryPoints`). Scopes open only when metrics are on (`metricsEnabled`: EMBER_METRICS or EMBER_TRACE): with
//   no data point to fill, the hot path pays nothing (no AsyncLocalStorage `run` or lookup), and the isolate totals
//   still count every call.
// - Attribution (best effort; the isolate totals are exact): `recordExecution` (metrics.ts) takes the scope's counts
//   into the next data point written in that scope, so each counted call lands in at most one point. A shard's reply
//   carries the counts of its side back to the Worker that records the `rpc` point (`CallMetrics.singletons`); a
//   mutation queued for a group commit keeps its own scope (shard.ts `Pending`) and takes that scope's counts into its
//   reply or commit point, never those of the event that happened to flush the batch. Where several points share one
//   scope (an action's `runQuery`/`runMutation` calls in the Worker, the items of one `queryBatch`), the first point
//   written after a call takes it. Calls made where no point is written (admin endpoints, the Cron Trigger's `System.tick`, background
//   `waitUntil` work such as the daily catalog re-registration) are in the isolate totals only (`singletonTotals`), and
//   so are the counts of mutations that never reach the commit loop's metrics: those refused when the `.e2ee()` catalog
//   gate fails (shard.ts, the failed registration included) and dedup hits answered from a stored outcome.
// - AsyncLocalStorage needs `nodejs_compat` (or `nodejs_compat_v2`) or `nodejs_als` (`ember deploy` and `ember dev`
//   add `nodejs_als` when none is set). Without them (the runtime embedded in a foreign Worker), nothing fails: the
//   per-operation counts are off and only the isolate totals count.
// - `@freecorps/ember-auth` does not depend on the runtime: it counts its Auth DO calls through the hook published at
//   `globalThis[Symbol.for("ember.singletonStub")]` (`installSingletonHook`): `(kind, method) => void`, count only. The
//   hook never sees the stub or the call's arguments, and cannot replace either: auth wraps its stub itself.

import { setActionScope } from "@freecorps/ember-server";

export type SingletonKind = "global" | "system" | "auth" | "root";

/** RPCs made to each singleton Durable Object. */
export interface SingletonCounts {
  global: number;
  system: number;
  auth: number;
  /**
   * The bucketed shard catalog's directory root `_dir:root` (#218, `rootStub`): present only once a call was counted
   * (absent = 0), so counts made before the root existed keep their shape. Not yet in the metrics data point.
   */
  root?: number;
}

interface Als<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}
type AlsModule = { AsyncLocalStorage?: new <T>() => Als<T> };

let als: Als<Required<SingletonCounts>> | null = null;
/** The dynamic import of `node:async_hooks` while it is under way (`nodejs_als` without `nodejs_compat`), else null. */
let alsLoading: Promise<void> | null = null;

/** The two scopes of the runtime: these counts, and which action is running, for `syncValue` (server sync-value.ts). */
function openScopes(Scope: new <T>() => Als<T>): void {
  if (als) return;
  als = new Scope();
  setActionScope(new Scope<object | undefined>());
}

/**
 * Loads AsyncLocalStorage without a static `node:` import (a Worker without `nodejs_compat`/`nodejs_als` could not
 * load the runtime then): `process.getBuiltinModule` where it exists (`nodejs_compat`), else a dynamic import
 * (`nodejs_als`), which fails quietly without either flag. The Worker's entry points wait for that import
 * (`singletonScopesReady`) before opening their first scope; in workerd it settles before the isolate's first event
 * anyway (packages/cli/test/runtime-flags.test.ts asks first thing). The Shard's entry points read `als` without
 * waiting: under `nodejs_als` alone, a Durable Object isolate whose first event arrives before the import settled
 * leaves that one event's calls out of its data point (Miniflare runs DOs in the Worker's isolate, so this is not
 * shown for DOs); the isolate totals count it either way.
 */
function loadAls(): void {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const m = proc?.getBuiltinModule?.("node:async_hooks") as AlsModule | undefined;
    if (m?.AsyncLocalStorage) {
      openScopes(m.AsyncLocalStorage);
      return;
    }
  } catch {
    // fall through to the dynamic import
  }
  // A variable specifier: a bundler without Node builtins (a foreign Worker's) leaves it alone.
  const specifier = "node:async_hooks";
  alsLoading = import(/* @vite-ignore */ specifier)
    .then(
      (m: AlsModule) => {
        if (m.AsyncLocalStorage) openScopes(m.AsyncLocalStorage);
      },
      () => undefined,
    )
    .then(() => {
      alsLoading = null;
    });
}
loadAls();

/** Whether per-operation counting works in this isolate (AsyncLocalStorage loaded). */
export function singletonScopesAvailable(): boolean {
  return als !== null;
}

/** null once AsyncLocalStorage is settled (loaded or unavailable); else the import to wait for. */
export function singletonScopesReady(): Promise<void> | null {
  return alsLoading;
}

/** Whether a scope was ever opened in this isolate (until then `takeSingletonCounts` makes no lookup). */
let scopesOpened = false;

/**
 * Runs `fn` in a counting scope. `fresh`: always a new scope (a Worker entry point, a queue message); otherwise one is
 * opened only when none is active (a Shard method called from inside another keeps its caller's scope). `on`: false
 * runs `fn` as is (metrics off).
 */
export function singletonScope<R>(fn: () => R, fresh = false, on = true): R {
  const a = als;
  if (!on || !a || (!fresh && a.getStore() !== undefined)) return fn();
  scopesOpened = true;
  return a.run(newScope(), fn);
}

/** A scope's store: the same shape as the totals (every kind, `root` included), so a count is a plain increment. */
const newScope = (): Required<SingletonCounts> => ({ global: 0, system: 0, auth: 0, root: 0 });

const totals: Required<SingletonCounts> = newScope();
/** Calls counted since the isolate started (the index of the next one): `singletonTotals().seen`. */
let seen = 0;
const RECENT_MAX = 256;
const recent: string[] = [];

/** Counts one RPC to a singleton: the isolate totals, and the operation's scope when there is one. */
export function countSingletonCall(kind: SingletonKind, method: string): void {
  totals[kind]++;
  seen++;
  if (recent.length >= RECENT_MAX) recent.shift();
  recent.push(`${kind}.${method}`);
  const s = als?.getStore();
  if (s) s[kind]++;
}

/**
 * The current scope's counts, reset to zero: they go into one data point (or one queued mutation, shard.ts); null when
 * there is no scope or nothing was counted in it.
 */
export function takeSingletonCounts(): SingletonCounts | null {
  return scopesOpened ? takeScopeCounts(als?.getStore()) : null;
}

/**
 * The current scope's counters themselves, or undefined (no scope, or none ever opened: no lookup then). A mutation
 * queued for a group commit keeps them (shard.ts `Pending`) and takes them when its point is written
 * (`takeScopeCounts`), so it gets the calls of its own scope, never those of the event that flushed the batch.
 */
export function currentSingletonScope(): SingletonCounts | undefined {
  return scopesOpened ? als?.getStore() : undefined;
}

/**
 * `takeSingletonCounts` for a scope kept by `currentSingletonScope`. The returned counts carry `root` only when it is not
 * zero, so counts made before the root existed keep their shape.
 */
export function takeScopeCounts(s: SingletonCounts | undefined): SingletonCounts | null {
  const root = s?.root ?? 0;
  if (!s || (s.global === 0 && s.system === 0 && s.auth === 0 && root === 0)) return null;
  const out: SingletonCounts = { global: s.global, system: s.system, auth: s.auth, ...(root ? { root } : {}) };
  s.global = s.system = s.auth = 0;
  if (s.root !== undefined) s.root = 0;
  return out;
}

/** Sum of two counts, either possibly absent. */
export function addSingletonCounts(a: SingletonCounts | null | undefined, b: SingletonCounts | null | undefined): SingletonCounts | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const root = (a.root ?? 0) + (b.root ?? 0);
  return { global: a.global + b.global, system: a.system + b.system, auth: a.auth + b.auth, ...(root ? { root } : {}) };
}

/**
 * Every singleton RPC counted in this isolate since it started: the totals, how many calls (`seen`) and the last
 * `RECENT_MAX` of them (`<kind>.<method>`, oldest first). Tests and diagnostics; nothing in production reads it.
 */
export function singletonTotals(): { counts: Required<SingletonCounts>; seen: number; recent: string[] } {
  return { counts: { ...totals }, seen, recent: [...recent] };
}

/**
 * The calls counted between two `singletonTotals()` snapshots, in order; throws when more happened than the ring keeps
 * (never a silently shortened list).
 */
export function singletonCallsBetween(before: { seen: number }, after: { seen: number; recent: string[] }): string[] {
  const n = after.seen - before.seen;
  if (n > after.recent.length) throw new Error(`singletonCallsBetween: ${n} calls, more than the ${after.recent.length} kept`);
  return n > 0 ? after.recent.slice(after.recent.length - n) : [];
}

/** Property names that are never RPC methods: read through as they are, never counted. */
const NOT_RPC: ReadonlySet<string> = new Set(["then", "toJSON", "dup", ...Object.getOwnPropertyNames(Object.prototype)]);

/**
 * Wraps `stub` so that each call of one of its methods runs `onCall(method)` first (singleton counting; the same shape
 * as `@freecorps/ember-auth`'s `authStub`). A method reads as a Proxy over the stub's own property (cached per name):
 * reading a property counts nothing and its own properties stay reachable (pipelining); only `apply` counts.
 */
export function countingProxy<T extends object>(stub: T, onCall: (method: string) => void): T {
  let methods: Map<string, unknown> | undefined;
  const outer: T = new Proxy(stub, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop);
      if (typeof prop !== "string" || typeof v !== "function" || NOT_RPC.has(prop)) return v;
      const cached = methods?.get(prop);
      if (cached) return cached;
      const fn = v as (...a: unknown[]) => unknown;
      const method = new Proxy(fn, {
        apply(f, self, args) {
          onCall(prop);
          return Reflect.apply(f, self === outer ? target : self, args);
        },
        get: (f, p) => Reflect.get(f, p),
      });
      (methods ??= new Map()).set(prop, method);
      return method;
    },
  });
  return outer;
}

/** A stub of a singleton Durable Object whose method calls are counted (`countSingletonCall`). */
export function countedStub<T extends object>(stub: T, kind: SingletonKind): T {
  return countingProxy(stub, (method) => countSingletonCall(kind, method));
}

/** Where the runtime publishes the counting hook for packages that cannot import it (`@freecorps/ember-auth`). */
export const SINGLETON_HOOK: unique symbol = Symbol.for("ember.singletonStub") as typeof SINGLETON_HOOK;

/** The hook: counts one call (`kind`, `method`); it sees neither the stub nor the arguments. */
export type SingletonHook = (kind: SingletonKind, method: string) => void;

const hook: SingletonHook = (kind, method) => {
  if (kind === "global" || kind === "system" || kind === "auth" || kind === "root") countSingletonCall(kind, typeof method === "string" ? method : "?");
};

/**
 * Publishes the counting hook (idempotent): the Worker and the Shard call it when they start. Non-writable and
 * non-configurable, so nothing else in the isolate replaces it afterwards. Something else already there (a foreign
 * value) stays: auth only ever calls the hook with `(kind, method)` and ignores what it returns, so it cannot be used
 * to see or swap the Auth stub; those calls are just not counted here.
 */
export function installSingletonHook(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[SINGLETON_HOOK] === hook) return;
  if (Object.getOwnPropertyDescriptor(g, SINGLETON_HOOK)) return;
  Object.defineProperty(g, SINGLETON_HOOK, { value: hook, writable: false, configurable: false, enumerable: false });
}

/**
 * Wraps the named methods of a Durable Object class's prototype in a counting scope (one per call made from outside
 * the object: an RPC, a WebSocket event, an alarm), when `on(instance)` (metrics on). A method called from inside
 * another keeps the caller's scope. Every name must be a prototype method (`scripts/check-singletons.ts` checks the
 * Shard's list, from its source); a name that is not throws here, when the module loads, so no test can pass with it.
 */
export function scopeEntryPoints(proto: object, names: readonly string[], on: (instance: unknown) => boolean): void {
  const p = proto as Record<string, unknown>;
  for (const name of names) {
    const orig = p[name];
    if (typeof orig !== "function") throw new Error(`scopeEntryPoints: ${name} is not a method`);
    const method = orig as (...a: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const a = als;
      if (!a || !on(this) || a.getStore() !== undefined) return method.apply(this, args);
      scopesOpened = true;
      return a.run(newScope(), () => method.apply(this, args));
    };
    Object.defineProperty(wrapped, "name", { value: name });
    Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true, enumerable: false });
  }
}
