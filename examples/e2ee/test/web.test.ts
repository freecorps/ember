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

describe("auth.fetchToken grants (#217 b4)", () => {
  /** /token and /get-session answer a grant; /update-user is our own write (an empty `set-auth-grant`). */
  const grantServer = (o: { grants: boolean }) => {
    const sent: Array<string | undefined> = [];
    let n = 0;
    let hold: Promise<void> | null = null;
    let release = () => {};
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const grant = (): Record<string, string> => (o.grants ? { "set-auth-grant": `g${++n}` } : {});
      if (path === "/api/auth/update-user") return new Response("{}", { status: 200, headers: o.grants ? { "set-auth-grant": "" } : {} });
      sent.push((init?.headers as Record<string, string>)["x-ember-grant"]);
      const token = jwt(Date.now() / 1000 + 300 + sent.length); // a different JWT per mint
      const h = hold;
      hold = null;
      if (h) await h;
      return new Response(JSON.stringify({ token }), { status: 200, headers: grant() });
    }) as typeof globalThis.fetch;
    return {
      fetch,
      sent,
      hold: () => void (hold = new Promise<void>((r) => (release = r))),
      release: () => release(),
    };
  };
  const signedIn = () => {
    const storage = memory();
    storage.setItem("ember.session", "s1");
    return storage;
  };

  it("sends the grant on /get-session too and keeps it beside the session: a reload sends it (G9); a reset drops it", async () => {
    const s = grantServer({ grants: true });
    const storage = signedIn();
    const auth = createAuth({ baseUrl: "https://app.test", storage, fetch: s.fetch });
    await auth.request("/get-session"); // gets g1
    expect(storage.getItem("ember.grant")).toBe("g1");
    // A reload: the stored grant goes on the first /get-session and /token.
    const reloaded = createAuth({ baseUrl: "https://app.test", storage, fetch: s.fetch });
    await reloaded.request("/get-session"); // sends g1, gets g2
    await reloaded.fetchToken(); // sends g2, gets g3
    await reloaded.request("/update-user", { name: "n" });
    expect(storage.getItem("ember.grant")).toBeNull();
    await reloaded.request("/get-session");
    await reloaded.signOut();
    expect(storage.getItem("ember.grant")).toBeNull();
    expect(s.sent).toEqual([undefined, "g1", "g2", "none", undefined]);
  });

  it("against a server without grants: no x-ember-grant, `fresh` skips the cache but sends no `none`", async () => {
    const s = grantServer({ grants: false });
    const auth = createAuth({ baseUrl: "https://app.test", storage: signedIn(), fetch: s.fetch });
    const a = await auth.fetchToken();
    expect(await auth.fetchToken()).toBe(a);
    expect(await auth.fetchToken({ fresh: true })).not.toBe(a);
    expect(s.sent).toEqual([undefined, undefined]);
  });

  it("sends the grant back, `none` on a fresh call once one was received, and drops both on a reset", async () => {
    const s = grantServer({ grants: true });
    const auth = createAuth({ baseUrl: "https://app.test", storage: signedIn(), fetch: s.fetch });
    const a = await auth.fetchToken({ fresh: true }); // no grant yet: no `none`
    await auth.fetchToken({ fresh: true });
    await auth.request("/update-user", { name: "n" });
    expect(await auth.fetchToken()).not.toBe(a); // the reset dropped the cached JWT
    expect(s.sent).toEqual([undefined, "none", "none"]); // (after our own write, the Auth DO is asked)
    await auth.request("/get-session");
    await auth.request("/update-user", { name: "n2" });
    await auth.request("/get-session");
    await auth.request("/get-session");
    expect(s.sent.slice(3)).toEqual(["g3", "none", "g5"]);
  });

  it("a plain mint overtaken by a fresh one never replaces its JWT, and answers the fresh one", async () => {
    const s = grantServer({ grants: false });
    const auth = createAuth({ baseUrl: "https://app.test", storage: signedIn(), fetch: s.fetch });
    s.hold();
    const plain = auth.fetchToken();
    const fresh = await auth.fetchToken({ fresh: true });
    s.release();
    expect(await plain).toBe(fresh);
    expect(await auth.fetchToken()).toBe(fresh);
    expect(s.sent).toHaveLength(2);
  });

  it("discards a /token answer sent before a reset and mints again", async () => {
    const s = grantServer({ grants: true });
    const auth = createAuth({ baseUrl: "https://app.test", storage: signedIn(), fetch: s.fetch });
    await auth.fetchToken();
    s.hold();
    const p = auth.fetchToken({ fresh: true });
    await auth.request("/update-user", { name: "n" });
    s.release();
    const t = await p;
    expect(s.sent).toEqual([undefined, "none", "none"]); // the held mint, then the re-mint (still fresh)
    expect(await auth.fetchToken()).toBe(t);
  });
  it("a /token answer that issued no grant drops the held one; past the re-mint budget the token is never cached", async () => {
    const opts = { grants: true, ttl: 10 }; // a 10 s JWT is inside the 30 s margin: never served from the cache
    const sent: Array<string | undefined> = [];
    let n = 0;
    let onToken: (() => Promise<unknown>) | undefined;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/auth/update-user") return new Response("{}", { status: 200, headers: { "set-auth-grant": "" } });
      sent.push((init?.headers as Record<string, string>)["x-ember-grant"]);
      const token = jwt(Date.now() / 1000 + opts.ttl + sent.length);
      await onToken?.();
      return new Response(JSON.stringify({ token }), { status: 200, headers: opts.grants ? { "set-auth-grant": `g${++n}` } : {} });
    }) as typeof globalThis.fetch;
    const auth = createAuth({ baseUrl: "https://app.test", storage: signedIn(), fetch });
    await auth.fetchToken(); // gets g1
    await auth.fetchToken(); // sends g1, gets g2
    opts.grants = false;
    await auth.fetchToken(); // sends g2, gets none: g2 dropped
    await auth.fetchToken();
    expect(sent).toEqual([undefined, "g1", "g2", undefined]);
    // A reset during every mint: answered after 3 re-mints, but never cached (a 300 s JWT would be).
    opts.ttl = 300;
    onToken = () => auth.request("/update-user", { name: "n" });
    const t = await auth.fetchToken({ fresh: true });
    expect(sent).toHaveLength(8);
    onToken = undefined;
    expect(await auth.fetchToken()).not.toBe(t);
    expect(sent).toHaveLength(9);
  });
});
