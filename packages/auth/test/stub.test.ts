/**
 * The Auth DO is a singleton (PLAN D16): its stub is made in one place (`src/stub.ts`), which hands it to the counting
 * hook `@freecorps/ember-runtime` publishes at `Symbol.for("ember.singletonStub")` when it runs in the isolate. This
 * package does not depend on the runtime: without the hook the stub is used as is.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { emberAuthLazy } from "../src/lazy.ts";
import { authStub } from "../src/stub.ts";
import config from "./auth.config.ts";
import { knownStatic } from "./worker.ts";

const HOOK = Symbol.for("ember.singletonStub");
const g = globalThis as unknown as Record<symbol, unknown>;
afterEach(() => {
  delete g[HOOK];
});

describe("authStub and the runtime's counting hook", () => {
  it("without the hook: the namespace's own stub", () => {
    const stub = authStub<object>(env as unknown as Record<string, unknown>, "AUTH", "auth");
    expect(stub).toBeTruthy();
    expect(() => authStub(env as unknown as Record<string, unknown>, "NO_SUCH_BINDING", "auth")).toThrow(/missing Durable Object binding NO_SUCH_BINDING/);
  });

  it("with the hook: the stub goes through it as kind auth, and what it returns is used", () => {
    const seen: Array<{ kind: string; stub: object }> = [];
    const wrapped = { wrapped: true };
    g[HOOK] = (kind: string, stub: object) => (seen.push({ kind, stub }), wrapped);
    expect(authStub<object>(env as unknown as Record<string, unknown>, "AUTH", "auth")).toBe(wrapped);
    expect(seen.map((s) => s.kind)).toEqual(["auth"]);
  });

  it("a session token (not a JWT) verified by emberAuthLazy reaches the Auth DO through the hook (#217)", async () => {
    const kinds: string[] = [];
    g[HOOK] = (kind: string, stub: object) => (kinds.push(kind), stub);
    const a = emberAuthLazy(async () => ({ default: config }), { project: "acme", binding: "AUTH_LAZY", static: knownStatic }, async () => import("../src/worker.ts"));
    expect(await a.verify("not-a-jwt-session-token-0123456789")).toBeNull();
    expect(kinds).toContain("auth");
  });
});
