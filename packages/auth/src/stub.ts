// The one place the Auth DO's stub is made (`scripts/check-singletons.ts`). The Auth DO is a singleton (PLAN D16):
// when `@freecorps/ember-runtime` runs in the same isolate it publishes a hook that counts every RPC through the stub
// (its singletons.ts, `Symbol.for("ember.singletonStub")`); this package does not depend on the runtime, so without
// the hook the stub is used as is.

type SingletonHook = (kind: "auth", stub: object) => object;

/** The Auth DO's stub (binding `bindingName`, `idFromName(instance)`), counted when the runtime's hook is there. */
export function authStub<T>(env: Record<string, unknown>, bindingName: string, instance: string): T {
  const ns = env[bindingName] as DurableObjectNamespace | undefined;
  if (!ns) throw new Error(`auth: missing Durable Object binding ${bindingName}`);
  const stub = ns.get(ns.idFromName(instance));
  const hook = (globalThis as unknown as Record<symbol, SingletonHook | undefined>)[Symbol.for("ember.singletonStub")];
  return (typeof hook === "function" ? hook("auth", stub) : stub) as unknown as T;
}
