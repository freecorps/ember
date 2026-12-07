/**
 * An app rule's window survives Better Auth's prune (#285, review round 2). Better Auth deletes `rateLimit` rows older
 * than the longest window it can see, and it never sees a `customRules` entry that is a function. With `routable` (the
 * Auth DO), `resolveAuthOptions` turns the app's object rules into functions, so it adds a plugin that carries their
 * longest window. Without it, a rule `{ window: 3600, max: 1 }` lost its row to the first prune (any request whose
 * window restarted, here a sign-up 61 s later) and allowed one request a minute instead of one an hour.
 *
 * Real `betterAuth` over the memory adapter, `Date.now` faked.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineAuth } from "../../src/index.ts";
import { resolveAuthOptions } from "../../src/options.ts";

type Rules = Record<string, { window: number; max: number }>;

const A = "203.0.113.1";
const B = "203.0.113.2";

function setup(customRules: Rules, routable: boolean) {
  const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [], rateLimit: [], jwks: [] };
  const config = defineAuth({ emailAndPassword: { enabled: true }, rateLimit: { customRules } });
  const resolved = resolveAuthOptions(config, { project: "p", ...(routable ? { routable: () => true } : {}) });
  const auth = betterAuth({ ...resolved, database: memoryAdapter(db), secret: "x".repeat(40), baseURL: "https://app.test" });
  let now = 1_000_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const post = async (path: string, ip: string) => {
    const res = await auth.handler(
      new Request(`https://app.test/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip, origin: "https://app.test" },
        body: JSON.stringify({ email: "a@example.com", password: "password123", name: "n" }),
      }),
    );
    // Better Auth may run the prune in the background: let it finish before the next step.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return res.status;
  };
  const rows = () => db.rateLimit!.map((row) => row.key);
  return { post, rows, advance: (ms: number) => void (now += ms) };
}

/** A's first sign-in, then a prune triggered by B 61 s later, then A again: the rule's window has not ended. */
async function signInAfterPrune(customRules: Rules, routable: boolean) {
  const { post, rows, advance } = setup(customRules, routable);
  const first = await post("/sign-in/email", A);
  await post("/sign-up/email", B); // B's bucket, window 10 s (Better Auth's sign-up rule)
  advance(61_000);
  await post("/sign-up/email", B); // B's window restarts: Better Auth prunes rows older than the longest window it sees
  const kept = rows().includes(`${A}|/sign-in/email`);
  const second = await post("/sign-in/email", A);
  advance(3_600_000);
  const afterWindow = await post("/sign-in/email", A);
  return { first, kept, second, afterWindow };
}

afterEach(() => void vi.restoreAllMocks());

describe("an app rule's window survives Better Auth's prune", () => {
  for (const [name, rules] of [
    ["an exact key", { "/sign-in/email": { window: 3600, max: 1 } }],
    ["a glob key", { "/sign-in/*": { window: 3600, max: 1 } }],
  ] as const) {
    it(`${name}, with \`routable\` (the Auth DO): the row is kept and the second sign-in within the hour gets 429`, async () => {
      const r = await signInAfterPrune(rules, true);
      expect(r.first).not.toBe(429);
      expect(r.kept).toBe(true);
      expect(r.second).toBe(429);
      expect(r.afterWindow).not.toBe(429);
    });

    it(`${name}, without \`routable\` (Better Auth sees the object rule itself): the same`, async () => {
      const r = await signInAfterPrune(rules, false);
      expect(r.first).not.toBe(429);
      expect(r.kept).toBe(true);
      expect(r.second).toBe(429);
      expect(r.afterWindow).not.toBe(429);
    });
  }

  it("the longest of several app windows is the one kept", async () => {
    const r = await signInAfterPrune({ "/sign-in/email": { window: 3600, max: 1 }, "/sign-up/email": { window: 30, max: 50 } }, true);
    expect(r.kept).toBe(true);
    expect(r.second).toBe(429);
  });
});
