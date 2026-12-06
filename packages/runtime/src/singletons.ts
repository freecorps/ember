// Singleton guard (PLAN D16, #221): every RPC to a singleton Durable Object (`global:main`, `System`, `Auth`) is
// counted, per operation and per isolate. A request routed to a non-global shard makes no such call in steady state;
// `test/singleton-guard.test.ts` holds the runtime to it and `scripts/check-singletons.ts` keeps every singleton stub
// behind `singletonStub` / `shardStub` (stubs.ts), which hand out the counting stubs made here.
//
// - Counting: a singleton stub is a Proxy whose methods (RPC calls, `fetch`) increment the counters before the call;
//   creating a stub counts nothing, and everything else (`id`, `name`, symbols such as `Symbol.dispose`) passes
//   through untouched. The RPC promise the stub returns is returned as is (promise pipelining keeps working).
// - Per operation: one AsyncLocalStorage scope per entry point, opened by the Worker (each `fetch`, each queue
//   message, `scheduled`) and by the Shard (each RPC method, WebSocket event and alarm turn: `scopeEntryPoints`).
//   `recordExecution` (metrics.ts) takes the scope's counts into the execution data point; a shard's reply carries
//   them back to the Worker that records the point (`CallMetrics.singletons`). Scopes open only when metrics are on
//   (`metricsEnabled`: EMBER_METRICS or EMBER_TRACE): with no data point to fill, the hot path pays nothing (no
//   AsyncLocalStorage `run` or lookup), and the isolate totals still count every call.
// - AsyncLocalStorage needs `nodejs_compat` or `nodejs_als` (`ember deploy` and `ember dev` add `nodejs_als` when
//   neither is set). Without them (the runtime embedded in a foreign Worker), nothing fails: the per-operation counts
//   are off and only the isolate totals count.
// - `@freecorps/ember-auth` does not depend on the runtime: it wraps its Auth DO stub through the hook published at
//   `globalThis[Symbol.for("ember.singletonStub")]` (`installSingletonHook`); absent, its stubs are not counted.

export type SingletonKind = "global" | "system" | "auth";

/** RPCs made to each singleton Durable Object. */
export interface SingletonCounts {
  global: number;
  system: number;
  auth: number;
}

interface Als<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}
type AlsModule = { AsyncLocalStorage?: new () => Als<SingletonCounts> };

let als: Als<SingletonCounts> | null = null;
let loading = false;

/**
 * Loads AsyncLocalStorage without a static `node:` import (a Worker without `nodejs_compat`/`nodejs_als` could not
 * load the runtime then): `process.getBuiltinModule` where it exists (`nodejs_compat`), else a dynamic import, which
 * settles before the isolate's first event (`nodejs_als`) or fails quietly (neither flag).
 */
function loadAls(): void {
  if (als || loading) return;
  loading = true;
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const m = proc?.getBuiltinModule?.("node:async_hooks") as AlsModule | undefined;
    if (m?.AsyncLocalStorage) {
      als = new m.AsyncLocalStorage();
      return;
    }
  } catch {
    // fall through to the dynamic import
  }
  // A variable specifier: a bundler without Node builtins (a foreign Worker's) leaves it alone.
  const specifier = "node:async_hooks";
  import(/* @vite-ignore */ specifier).then(
    (m: AlsModule) => {
      if (!als && m.AsyncLocalStorage) als = new m.AsyncLocalStorage();
    },
    () => undefined,
  );
}
loadAls();

/** Whether per-operation counting works in this isolate (AsyncLocalStorage loaded). */
export function singletonScopesAvailable(): boolean {
  return als !== null;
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
  return a.run({ global: 0, system: 0, auth: 0 }, fn);
}

const totals: SingletonCounts = { global: 0, system: 0, auth: 0 };
const RECENT_MAX = 64;
const recent: string[] = [];

/** Counts one RPC to a singleton: the isolate totals, and the operation's scope when there is one. */
export function countSingletonCall(kind: SingletonKind, method: string): void {
  totals[kind]++;
  if (recent.length >= RECENT_MAX) recent.shift();
  recent.push(`${kind}.${method}`);
  const s = als?.getStore();
  if (s) s[kind]++;
}

/** The current scope's counts, reset to zero (they go into one data point); null when none or all zero. */
export function takeSingletonCounts(): SingletonCounts | null {
  if (!scopesOpened) return null;
  const s = als?.getStore();
  if (!s || (s.global === 0 && s.system === 0 && s.auth === 0)) return null;
  const out = { global: s.global, system: s.system, auth: s.auth };
  s.global = s.system = s.auth = 0;
  return out;
}

/** Sum of two counts, either possibly absent. */
export function addSingletonCounts(a: SingletonCounts | null | undefined, b: SingletonCounts | null | undefined): SingletonCounts | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return { global: a.global + b.global, system: a.system + b.system, auth: a.auth + b.auth };
}

/**
 * Every singleton RPC counted in this isolate since it started: the totals and the last calls (`<kind>.<method>`).
 * Tests and `ember dev` diagnostics; nothing in production reads it.
 */
export function singletonTotals(): { counts: SingletonCounts; recent: string[] } {
  return { counts: { ...totals }, recent: [...recent] };
}

/**
 * A stub of a singleton Durable Object whose method calls are counted (`countSingletonCall`). Only functions read by a
 * string key are wrapped; `then` stays as it is so a stub is never mistaken for a promise.
 */
export function countedStub<T extends object>(stub: T, kind: SingletonKind): T {
  return new Proxy(stub, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop);
      if (typeof prop !== "string" || prop === "then" || typeof v !== "function") return v;
      return (...args: unknown[]): unknown => {
        countSingletonCall(kind, prop);
        return Reflect.apply(v as (...a: unknown[]) => unknown, target, args);
      };
    },
  });
}

/** Where the runtime publishes `countedStub` for packages that cannot import it (`@freecorps/ember-auth`). */
export const SINGLETON_HOOK: unique symbol = Symbol.for("ember.singletonStub") as typeof SINGLETON_HOOK;

/** Publishes the counting hook (idempotent): the Worker and the Shard call it when they start. */
export function installSingletonHook(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[SINGLETON_HOOK] === undefined) g[SINGLETON_HOOK] = (kind: SingletonKind, stub: object) => countedStub(stub, kind);
}

/**
 * Wraps the named methods of a Durable Object class's prototype in a counting scope (one per call made from outside
 * the object: an RPC, a WebSocket event, an alarm), when `on(instance)` (metrics on). A method called from inside
 * another keeps the caller's scope.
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
      return a.run({ global: 0, system: 0, auth: 0 }, () => method.apply(this, args));
    };
    Object.defineProperty(wrapped, "name", { value: name });
    Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true, enumerable: false });
  }
}
