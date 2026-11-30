// The page's client modules on their own (web/src/auth.ts, web/src/secure.ts): what a network blip, an ended session
// and a user without an encrypted account do, with fakes (no runtime).
import { describe, expect, it } from "vitest";
import { createAuth } from "../web/src/auth.ts";

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
const jwt = (exp: number) => `x.${btoa(JSON.stringify({ exp })).replaceAll("=", "")}.y`;

describe("auth.fetchToken", () => {
  it("null (and signed out) only on a 401; a network error or a 5xx throws and keeps the session", async () => {
    let answer: () => Response = () => new Response(JSON.stringify({ token: jwt(Date.now() / 1000 + 300) }), { status: 200 });
    const storage = memory();
    storage.setItem("ember.session", "s1");
    const auth = createAuth({ baseUrl: "https://app.test", storage, fetch: (async () => answer()) as typeof fetch });
    let changes = 0;
    auth.subscribe(() => changes++);

    answer = () => new Response("{}", { status: 503 });
    await expect(auth.fetchToken()).rejects.toThrow();
    answer = () => {
      throw new TypeError("network down");
    };
    await expect(auth.fetchToken()).rejects.toThrow("network down");
    // Still signed in: no listener told (EmberClient would read a change of identity and lock the E2EE keys).
    expect(auth.signedIn).toBe(true);
    expect(changes).toBe(0);

    answer = () => new Response(JSON.stringify({ token: jwt(Date.now() / 1000 + 300) }), { status: 200 });
    expect(await auth.fetchToken()).toMatch(/^x\./);

    // The session ended on the server: 401 → null, forgotten.
    const fresh = createAuth({ baseUrl: "https://app.test", storage, fetch: (async () => new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 })) as typeof fetch });
    expect(await fresh.fetchToken()).toBeNull();
    expect(fresh.signedIn).toBe(false);
    expect(storage.getItem("ember.session")).toBeNull();
  });
});
