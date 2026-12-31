/**
 * `emberAuthLazy` asks the Auth DO's limiter before it hashes a password (#288) only where the limiter is on, as `emberAuth`
 * does (#454): with `rateLimit.enabled: false`, or under `ember dev`, it was one call per sign-up that could only say
 * nothing. Plain Node: the Auth DO is a fake binding that notes its calls.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, env: {} }));

const { defineAuth, authStaticSettings } = await import("../../src/index.ts");
const { emberAuthLazy } = await import("../../src/lazy.ts");
const { sameStaticSettings } = await import("../../src/settings.ts");

const ORIGIN = "https://app.test";
const configOf = (enabled: boolean | undefined) => defineAuth({ baseURL: ORIGIN, emailAndPassword: { enabled: true }, ...(enabled === undefined ? {} : { rateLimit: { enabled } }) });

function fakeEnv(dev: boolean) {
  const calls: string[] = [];
  const object = {
    rateLimitCheck: async () => (calls.push("rateLimitCheck"), null),
    credentialHash: async (_by: unknown, limited?: unknown) => (calls.push(limited ? "credentialHash+limit" : "credentialHash"), limited ? { hash: null, rateLimitChecked: true } : null),
    handle: async (_request: Request, plan?: { rateLimitChecked?: true }) => (calls.push(plan?.rateLimitChecked ? "handle (counted)" : "handle"), Response.json({})),
  };
  const env = { AUTH: { idFromName: (name: string) => name, get: () => object }, BETTER_AUTH_SECRET: "lazy-limit-secret-lazy-limit-secret", ...(dev ? { EMBER_LOCAL_DEV: "1" } : {}) };
  return { env: env as never, calls };
}

const post = (path: string) =>
  new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.test", password: "password-1234", name: "A" }) });

const ASKS = { signUp: ["rateLimitCheck", "handle (counted)"], signIn: ["credentialHash+limit", "handle (counted)"] };
const DOES_NOT = { signUp: ["handle"], signIn: ["credentialHash", "handle"] };

describe("emberAuthLazy: the limiter is asked before the hash only where it is on (#454)", () => {
  it.each([
    { enabled: undefined, dev: false, calls: ASKS },
    { enabled: true, dev: false, calls: ASKS },
    { enabled: false, dev: false, calls: DOES_NOT },
    { enabled: undefined, dev: true, calls: DOES_NOT },
    { enabled: true, dev: true, calls: ASKS },
    { enabled: false, dev: true, calls: DOES_NOT },
  ])("rateLimit.enabled $enabled, ember dev $dev", async ({ enabled, dev, calls }) => {
    const config = configOf(enabled);
    const auth = emberAuthLazy(async () => ({ default: config }), { project: "limit", static: authStaticSettings(config) });
    const callsOf = async (path: string) => {
      const world = fakeEnv(dev);
      expect((await auth.fetch(post(path), world.env))!.status).toBe(200);
      return world.calls;
    };
    expect({ signUp: await callsOf("/sign-up/email"), signIn: await callsOf("/sign-in/email") }).toEqual(calls);
    expect(auth.loaded()).toBe(false);
    // The full `emberAuth` does the same.
    await auth.load();
    expect({ signUp: await callsOf("/sign-up/email"), signIn: await callsOf("/sign-in/email") }).toEqual(calls);
  });

  it("a build by an older CLI does not say: it asks, and its settings are not taken for others", async () => {
    const config = configOf(false);
    const now = authStaticSettings(config)!;
    const { rateLimit: _, ...worker } = now.worker!;
    const old = { ...now, worker };
    const auth = emberAuthLazy(async () => ({ default: config }), { project: "limit", static: old });
    const world = fakeEnv(false);
    await auth.fetch(post("/sign-up/email"), world.env);
    expect(world.calls).toEqual(ASKS.signUp);
    expect(sameStaticSettings(now, old)).toBe(true);
    // Two that both say, and differ, are others.
    expect(sameStaticSettings(now, authStaticSettings(configOf(undefined))!)).toBe(false);
    expect(sameStaticSettings(now, authStaticSettings(configOf(true))!)).toBe(false);
  });
});
