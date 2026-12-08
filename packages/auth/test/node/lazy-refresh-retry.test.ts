/**
 * `emberAuthLazy` in `ember.refresh` mode "worker" (#217 b5, review thread r4841118167): the refresh path it imports on
 * the first request past the gate is not cached when that import (or `sharedRefreshPath`) fails. That request fails;
 * the next one imports again and is served. Plain Node: `cloudflare:workers` stubbed (the Auth class is not used here),
 * the Auth DO a fake binding whose `handle` answers.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, env: {} }));

/** How many of the next `sharedRefreshPath` calls throw. */
const failures = vi.hoisted(() => ({ next: 0, calls: 0 }));
vi.mock("../../src/refresh/worker-path.ts", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../src/refresh/worker-path.ts")>();
  return {
    ...m,
    sharedRefreshPath: (...a: Parameters<typeof m.sharedRefreshPath>) => {
      failures.calls++;
      if (failures.next > 0) {
        failures.next--;
        throw new Error("the refresh path failed to load");
      }
      return m.sharedRefreshPath(...a);
    },
  };
});

const { defineAuth, authStaticSettings } = await import("../../src/index.ts");
const { emberAuthLazy } = await import("../../src/lazy.ts");

const ORIGIN = "https://app.test";
const config = defineAuth({ baseURL: ORIGIN, ember: { refresh: { mode: "worker" } } });
const known = authStaticSettings(config)!;

/** An `AUTH` namespace whose one object answers every DO-path request with a token, counting them. */
function fakeEnv() {
  const handled: string[] = [];
  const obj = {
    handle: async (request: Request) => {
      handled.push(new URL(request.url).pathname);
      return new Response(JSON.stringify({ token: "from-the-do" }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const ns = { idFromName: (name: string) => name, get: () => obj };
  return { env: { AUTH: ns, BETTER_AUTH_SECRET: "lazy-retry-secret-lazy-retry-secret" } as never, handled };
}

const tokenRequest = () => new Request(`${ORIGIN}/api/auth/token`, { headers: { authorization: "Bearer tok0123456789abcdefghijklmnopqrstu" } });

beforeEach(() => {
  failures.next = 0;
  failures.calls = 0;
});

describe("emberAuthLazy: a failed refresh-path load is retried, not cached", () => {
  it("the first request's sharedRefreshPath throws: that request fails, the next one loads the path and is served", async () => {
    expect(known.refresh?.mode).toBe("worker");
    const auth = emberAuthLazy(async () => ({ default: config }), { project: "retry", static: known });
    const { env, handled } = fakeEnv();
    failures.next = 1;
    await expect(auth.fetch(tokenRequest(), env)).rejects.toThrow("the refresh path failed to load");
    expect(failures.calls).toBe(1);
    expect(handled).toEqual([]);
    // The next request imports again (a second call), and the path serves it: no grant, so the DO path.
    const r = await auth.fetch(tokenRequest(), env);
    expect(r!.status).toBe(200);
    expect(await r!.json()).toEqual({ token: "from-the-do" });
    expect(failures.calls).toBe(2);
    expect(handled).toEqual(["/api/auth/token"]);
    expect(auth.workerStats().refreshFallbacks["no-grant"]).toBe(1);
    // Loaded once it succeeded: a third request reuses it (no third call).
    expect((await auth.fetch(tokenRequest(), env))!.status).toBe(200);
    expect(failures.calls).toBe(2);
    expect(handled).toEqual(["/api/auth/token", "/api/auth/token"]);
    expect(auth.loaded()).toBe(false);
  });
});
