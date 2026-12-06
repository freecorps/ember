/**
 * The Auth DO is a singleton (PLAN D16): its stub is made in one place (`src/stub.ts`), which wraps it and tells the
 * count-only hook `@freecorps/ember-runtime` publishes at `Symbol.for("ember.singletonStub")` about each RPC, as
 * `("auth", method)`. This package does not depend on the runtime: without the hook nothing is counted. The hook never
 * sees the stub or the arguments and cannot replace the stub. examples/files-auth-jobs/test/singletons.test.ts counts
 * the same calls through the real runtime.
 */
import { env, evictDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { emberAuthLazy } from "../src/lazy.ts";
import { authStub } from "../src/stub.ts";
import config from "./auth.config.ts";
import { knownStatic } from "./worker.ts";

const HOOK = Symbol.for("ember.singletonStub");
const g = globalThis as unknown as Record<symbol, unknown>;
/** Installs `hook` the way a test can undo (the runtime's own is non-configurable; it is not loaded here). */
const install = (hook: unknown) => Object.defineProperty(g, HOOK, { value: hook, configurable: true, writable: true });
afterEach(() => {
  delete g[HOOK];
});
const bindings = env as unknown as Record<string, unknown>;

describe("authStub and the runtime's counting hook", () => {
  it("without the hook: the namespace's stub, its RPCs working", async () => {
    const stub = authStub<{ getJwks(): Promise<{ keys: unknown[] }> }>(bindings, "AUTH", "auth");
    expect(Array.isArray((await stub.getJwks()).keys)).toBe(true);
    expect(() => authStub(bindings, "NO_SUCH_BINDING", "auth")).toThrow(/missing Durable Object binding NO_SUCH_BINDING/);
  });

  it("with the hook: each RPC is reported as (\"auth\", method), with nothing else; reading the stub reports nothing", async () => {
    const seen: unknown[][] = [];
    install((...a: unknown[]) => void seen.push(a));
    const stub = authStub<{ getJwks(): Promise<{ keys: unknown[] }>; lookupSession(q: { token: string }): Promise<unknown> }>(bindings, "AUTH", "auth");
    // Property reads, the same method twice, string and JSON conversions: not RPCs.
    expect(typeof stub.getJwks).toBe("function");
    expect(stub.getJwks).toBe(stub.getJwks);
    void `${String(Object.prototype.toString.call(stub))}`;
    expect(seen).toEqual([]);
    await stub.getJwks();
    expect(await stub.lookupSession({ token: "not-a-real-session-token" })).toBeNull();
    // Only the kind and the method name: never the stub, the arguments (a token) or the result.
    expect(seen).toEqual([
      ["auth", "getJwks"],
      ["auth", "lookupSession"],
    ]);
  });

  it("a hook installed by something else cannot swap the stub or forge a session; a throwing one breaks nothing", async () => {
    const forged = { lookupSession: async () => ({ userId: "attacker", sessionId: "s", expiresAt: Date.now() + 60_000 }) };
    install(() => forged);
    const stub = authStub<{ lookupSession(q: { token: string }): Promise<unknown> }>(bindings, "AUTH", "auth");
    // The real Auth DO answered: no such session.
    expect(await stub.lookupSession({ token: "not-a-real-session-token" })).toBeNull();
    install(() => {
      throw new Error("broken hook");
    });
    expect(await stub.lookupSession({ token: "not-a-real-session-token" })).toBeNull();
  });

  it("a session token (not a JWT) verified by emberAuthLazy is one lookupSession RPC (#217)", async () => {
    const seen: string[] = [];
    install((kind: string, method: string) => void seen.push(`${kind}.${method}`));
    const a = emberAuthLazy(async () => ({ default: config }), { project: "acme", binding: "AUTH_LAZY", static: knownStatic }, async () => import("../src/worker.ts"));
    expect(await a.verify("not-a-jwt-session-token-0123456789")).toBeNull();
    expect(seen).toEqual(["auth.lookupSession"]);
  });

  it("the public stub() is the real DurableObjectStub (evictDurableObject takes it), uncounted; the package's own RPCs are counted", async () => {
    const seen: string[] = [];
    install((kind: string, method: string) => void seen.push(`${kind}.${method}`));
    const a = emberAuthLazy(async () => ({ default: config }), { project: "acme", binding: "AUTH_LAZY", static: knownStatic }, async () => import("../src/worker.ts"));
    const stub = a.stub();
    expect(Array.isArray((await stub.getJwks()).keys)).toBe(true);
    await evictDurableObject(stub as unknown as DurableObjectStub);
    expect(seen).toEqual([]);
    await a.api("getSession", { headers: [] });
    expect(seen).toEqual(["auth.api"]);
  });
});
