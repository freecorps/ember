/**
 * `emberAuthLazy` asks the Auth DO's limiter before it hashes a password (#288). Whether the limiter is on, only the object
 * says (#454): the build evaluates the config in Node, where `NODE_ENV` and the like are not what the deployed bundle has.
 * On a path that hashes only (a sign-up), where the check is a call of its own, a limiter that said it is off is not asked
 * for a while. Plain Node: the Auth DO is a fake binding that notes its calls.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const SHARDS = vi.hoisted(() => ({ EMBER_AUTH_SHARDS: "2", EMBER_AUTH_PLACE_KEY: "5a".repeat(32) }));
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, env: SHARDS }));

const { defineAuth, authStaticSettings } = await import("../../src/index.ts");
const { emberAuthLazy } = await import("../../src/lazy.ts");

const ORIGIN = "https://app.test";
const configOf = (enabled: boolean, shards = 1) => defineAuth({ baseURL: ORIGIN, emailAndPassword: { enabled: true }, rateLimit: { enabled }, ...(shards > 1 ? { ember: { shards } } : {}) });

/** `limiter`: what the object's own config makes of it, and "old" one from before it says so. */
function fakeEnv(at: { limiter: "on" | "off" | "old" }) {
  const calls: string[] = [];
  const object = {
    rateLimitCheck: async () => (calls.push("rateLimitCheck"), at.limiter === "off" ? false : null),
    credentialHash: async (_by: unknown, limited?: unknown) => (calls.push(limited ? "credentialHash+limit" : "credentialHash"), limited ? { hash: null, rateLimitChecked: true } : null),
    handle: async (_request: Request, plan?: { rateLimitChecked?: true }) => (calls.push(plan?.rateLimitChecked ? "handle (counted)" : "handle"), Response.json({})),
  };
  const env = { AUTH: { idFromName: (name: string) => name, get: () => object }, BETTER_AUTH_SECRET: "lazy-limit-secret-lazy-limit-secret", ...SHARDS };
  return { env: env as never, of: async (run: () => Promise<unknown>) => (calls.splice(0), await run(), calls.splice(0)) };
}

const post = (path: string) =>
  new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.test", password: "password-1234", name: "A" }) });

const ASKED = ["rateLimitCheck", "handle (counted)"];
afterEach(() => void vi.useRealTimers());

describe("emberAuthLazy: the limiter itself says whether it is on (#454)", () => {
  it.each([1, 2])("off when the config was built, and on where it runs (`NODE_ENV`): asked before each hash (Auth shards: %s)", async (shards) => {
    const auth = emberAuthLazy(async () => ({ default: configOf(true, shards) }), { project: "limit", static: authStaticSettings(configOf(false, shards)) });
    const w = fakeEnv({ limiter: "on" });
    for (let i = 0; i < 2; i++) expect(await w.of(() => auth.fetch(post("/sign-up/email"), w.env))).toEqual(ASKED);
    expect((await w.of(() => auth.fetch(post("/sign-in/email"), w.env))).filter((c) => c !== "credentialHash")).toEqual(["credentialHash+limit", "handle (counted)"]);
  });

  it.each([1, 2])("off: asked by the first sign-up, not by the ones after it, and again after a minute (Auth shards: %s)", async (shards) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const auth = emberAuthLazy(async () => ({ default: configOf(false, shards) }), { project: "limit", static: authStaticSettings(configOf(false, shards)) });
    const at = { limiter: "off" as "on" | "off" };
    const w = fakeEnv(at);
    const signUp = () => w.of(() => auth.fetch(post("/sign-up/email"), w.env));
    expect([await signUp(), await signUp(), await signUp()]).toEqual([ASKED, ["handle"], ["handle"]]);
    // Another version of the object (a deploy, a rollback) may have it on: heard within the minute.
    at.limiter = "on";
    vi.setSystemTime(Date.now() + 61_000);
    expect([await signUp(), await signUp()]).toEqual([ASKED, ASKED]);
  });

  it("an object from before it says so: asked each time", async () => {
    const auth = emberAuthLazy(async () => ({ default: configOf(false) }), { project: "limit", static: authStaticSettings(configOf(false)) });
    const w = fakeEnv({ limiter: "old" });
    for (let i = 0; i < 2; i++) expect(await w.of(() => auth.fetch(post("/sign-up/email"), w.env))).toEqual(ASKED);
  });

  it("the build's settings do not say", () => {
    expect(authStaticSettings(configOf(false))!.worker).toEqual({ hasher: "default" });
  });
});
