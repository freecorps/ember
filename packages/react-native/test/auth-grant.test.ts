// #217 b4: the RN client's grant handling (auth-refresh.md §2.4, §5.1, §11 row 11).
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberClient, mutateOverHttp, unsafeRef } from "@freecorps/ember-client";
import { asyncGrantStore, createEmberAuthClient, memoryGrantStore, type EmberAuthClientOptions, type GrantStore } from "../src/index.ts";

const b64url = (o: unknown) => btoa(JSON.stringify(o)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const NOW = 1_800_000_000_000;
let minted = 0;
const makeJwt = (sub: string) => `${b64url({ alg: "EdDSA" })}.${b64url({ sub, exp: Math.floor(NOW / 1000) + 300, n: ++minted })}.sig`;

interface Call {
  path: string;
  grant: string | undefined;
}

/**
 * A Better Auth with a refresh-mode Worker in front: `grants` on, `/token` and `/get-session` answer `set-auth-grant`
 * (`g<n>`); `/update-user` is the caller's own write (an empty `set-auth-grant`). `hold` parks the next `/token`.
 */
function server(o: { grants: boolean; failWithGrant?: boolean; onToken?: (() => Promise<unknown>) | undefined; resetJwt?: boolean; tokenResets?: boolean }) {
  let down = 0;
  const calls: Call[] = [];
  let n = 0;
  let held: { release: () => void } | null = null;
  let holdNext = false;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/api/auth", "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ path, grant: headers["x-ember-grant"] });
    if (down > 0) {
      down--;
      throw new TypeError("Failed to fetch");
    }
    if (o.failWithGrant && headers["x-ember-grant"]) throw new TypeError("Failed to fetch");
    const grant = (): Record<string, string> => (o.grants ? { "set-auth-grant": `g${++n}` } : {});
    const json = (data: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json", ...extra } });
    switch (path) {
      case "/get-session":
        return json({ user: { id: "u1", email: "a@b.c" }, session: { userId: "u1" } }, grant());
      case "/token": {
        // The claims are read when the request arrives, the answer comes back when released.
        const token = makeJwt("u1");
        await o.onToken?.();
        if (holdNext) {
          holdNext = false;
          await new Promise<void>((release) => (held = { release }));
        }
        return json({ token }, o.tokenResets ? { "set-auth-grant": "" } : grant());
      }
      case "/update-user":
        // `resetJwt`: the answer also carries a JWT minted after the write (`set-auth-jwt`).
        return json({ status: true }, o.grants ? { "set-auth-grant": "", ...(o.resetJwt ? { "set-auth-jwt": makeJwt("u1") } : {}) } : {});
      case "/sign-in/email":
        return json({ token: "sess-2", user: { id: "u2", email: "x@y.z" } }, { "set-auth-token": "sess-2" });
    }
    return new Response("{}", { status: 404 });
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    tokenCalls: () => calls.filter((c) => c.path === "/token"),
    hold: () => void (holdNext = true),
    release: () => held?.release(),
    /** The network fails the next `n` requests. */
    down: (n: number) => void (down = n),
  };
}

function client(s: ReturnType<typeof server>, o: Partial<EmberAuthClientOptions> = {}) {
  let session: string | null = "sess-1";
  return createEmberAuthClient({
    url: "https://app.example.com",
    fetch: s.fetch,
    tokenStore: { get: async () => session, set: async (t) => void (session = t), clear: async () => void (session = null) },
    now: () => NOW,
    ...o,
  });
}

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { location?: unknown }).location;
});

describe("EmberAuthClient grants (#217 b4)", () => {
  it("is dormant against a server that sends no grant: no x-ember-grant, not even `none` on a fresh call", async () => {
    const s = server({ grants: false });
    const auth = client(s);
    await auth.ready();
    await settle(); // the launch's /get-session
    const a = await auth.fetchToken();
    expect(await auth.fetchToken()).toBe(a); // cached
    const b = await auth.fetchToken({ fresh: true });
    expect(b).not.toBe(a); // `fresh` skips the cache
    expect(await auth.fetchToken()).toBe(b);
    await auth.request("/update-user", { body: {} });
    expect(await auth.fetchToken()).toBe(b); // no reset from a server without grants
    expect(s.tokenCalls()).toEqual([
      { path: "/token", grant: undefined },
      { path: "/token", grant: undefined },
    ]);
  });

  it("keeps the launch's /get-session grant, sends it on /token, and takes each /token answer's", async () => {
    const s = server({ grants: true });
    const store = memoryGrantStore();
    const auth = client(s, { grantStore: store });
    await auth.ready();
    await settle();
    expect(await store.get()).toBe("g1");
    await auth.fetchToken();
    expect(await store.get()).toBe("g2");
    await auth.fetchToken({ fresh: true });
    // The launch's /get-session had none to send; `fresh` sends `none` (the DO path) since a grant was received.
    expect(s.calls.map((c) => [c.path, c.grant])).toEqual([
      ["/get-session", undefined],
      ["/token", "g1"],
      ["/token", "none"],
    ]);
    expect(await store.get()).toBe("g3");
  });

  it("sends the grant on /get-session too (G9), and takes its answer's; other paths carry none", async () => {
    const s = server({ grants: true });
    const store = memoryGrantStore();
    const auth = client(s, { grantStore: store });
    await auth.ready();
    await settle();
    await auth.request("/get-session");
    await auth.request("/get-session", { query: { disableRefresh: "true" } });
    await auth.request("/update-user", { body: { name: "n" } });
    expect(s.calls.map((c) => [c.path, c.grant])).toEqual([
      ["/get-session", undefined],
      ["/get-session", "g1"],
      ["/get-session", "g2"],
      ["/update-user", undefined],
    ]);
  });

  it("a /get-session answer that issued no grant drops the held one", async () => {
    const o = { grants: true };
    const s = server(o);
    const store = memoryGrantStore();
    const auth = client(s, { grantStore: store });
    await auth.ready();
    await settle();
    expect(await store.get()).toBe("g1");
    o.grants = false;
    await auth.request("/get-session");
    expect(await store.get()).toBeNull();
    await auth.request("/get-session");
    expect(s.calls.map((c) => c.grant)).toEqual([undefined, "g1", undefined]);
  });

  it("asyncGrantStore keeps the grant in AsyncStorage across launches; a cold launch sends it on /get-session", async () => {
    const kv = new Map<string, string>();
    const as = { getItem: async (k: string) => kv.get(k) ?? null, setItem: async (k: string, v: string) => void kv.set(k, v), removeItem: async (k: string) => void kv.delete(k) };
    const s = server({ grants: true });
    const first = client(s, { grantStore: asyncGrantStore(as) });
    await first.ready();
    await settle();
    expect(kv.get("ember.grant")).toBe("g1");
    // A new process: the stored grant goes on the launch's /get-session.
    const second = client(s, { grantStore: asyncGrantStore(as, "ember.grant") });
    await second.ready();
    await settle();
    expect(s.calls.map((c) => [c.path, c.grant])).toEqual([
      ["/get-session", undefined],
      ["/get-session", "g1"],
    ]);
    expect(kv.get("ember.grant")).toBe("g2");
    expect(() => asyncGrantStore(null)).toThrow("asyncGrantStore: install @react-native-async-storage/async-storage or pass a store");
  });

  it("loads a stored grant at launch; `grantStore: false` keeps and sends none", async () => {
    const s = server({ grants: true });
    const store: GrantStore = memoryGrantStore();
    await store.set("kept");
    const auth = client(s, { grantStore: store, validateOnLoad: false });
    await auth.fetchToken();
    expect(s.tokenCalls()[0]!.grant).toBe("kept");

    const s2 = server({ grants: true });
    const off = client(s2, { grantStore: false });
    await off.ready();
    await settle();
    await off.fetchToken();
    await off.fetchToken({ fresh: true });
    expect(s2.tokenCalls().map((c) => c.grant)).toEqual([undefined, undefined]);
  });

  it("an empty set-auth-grant drops the grant and the cached JWT", async () => {
    const s = server({ grants: true });
    const store = memoryGrantStore();
    const auth = client(s, { grantStore: store });
    await auth.ready();
    await settle();
    const a = await auth.fetchToken();
    await auth.request("/update-user", { body: { name: "n" } });
    expect(await store.get()).toBeNull();
    const b = await auth.fetchToken();
    expect(b).not.toBe(a); // the cache went with it
    expect(s.tokenCalls().map((c) => c.grant)).toEqual(["g1", "none"]); // the next /token is the DO's, whatever the Worker has
  });

  it("after a reset, `none` goes on /token and /get-session until one of them has answered, and not to another session", async () => {
    const s = server({ grants: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    s.calls.length = 0;
    const write = () => auth.request("/update-user", { body: { name: "n" } });
    await write();
    await auth.request("/get-session");
    await auth.fetchToken();
    await write();
    await auth.request("/sign-in/email", { body: {} }); // (another path carries nothing, and changes nothing)
    await auth.fetchToken();
    await auth.request("/get-session");
    const sent = s.calls.filter((c) => c.path !== "/update-user").map((c) => [c.path, c.grant]);
    expect(sent).toEqual([["/get-session", "none"], ["/token", "g2"], ["/sign-in/email", undefined], ["/token", "none"], ["/get-session", "g4"]]);
    await write();
    s.calls.length = 0;
    await auth.signInEmail({ email: "x@y.z", password: "p" });
    await auth.fetchToken();
    expect(s.tokenCalls().map((c) => c.grant)).toEqual([undefined]);
  });

  it("where the header is not sent, a reset does not send it either", async () => {
    const s = server({ grants: true });
    const auth = client(s, { grantHeader: "never" });
    await auth.ready();
    await auth.request("/update-user", { body: { name: "n" } });
    await auth.fetchToken();
    expect(s.tokenCalls().map((c) => c.grant)).toEqual([undefined]);
  });

  it("keeps the reset answer's own set-auth-jwt (minted after the write): the next fetchToken mints nothing", async () => {
    const s = server({ grants: true, resetJwt: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    const a = await auth.fetchToken();
    const r = await auth.request("/update-user", { body: { name: "n" } });
    const own = r.headers.get("set-auth-jwt");
    expect(own).toBeTruthy();
    expect(await auth.fetchToken()).toBe(own);
    expect(own).not.toBe(a);
    expect(s.tokenCalls()).toHaveLength(1);
  });

  it("a /token answer that carries its own reset is kept and cached, not minted again", async () => {
    const s = server({ grants: true, tokenResets: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    const t = await auth.fetchToken();
    expect(await auth.fetchToken()).toBe(t);
    expect(s.tokenCalls()).toHaveLength(1);
  });

  it("discards a /token answer sent before a reset and mints again", async () => {
    const s = server({ grants: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    s.hold();
    const p = auth.fetchToken();
    await settle();
    const joined = auth.fetchToken(); // waits on the same mint
    await auth.request("/update-user", { body: { name: "n" } });
    s.release();
    const t = await p;
    expect(await joined).toBe(t);
    // Two /token: the held one (its answer predates the write) and the re-mint, which the DO makes (after a reset).
    expect(s.tokenCalls().map((c) => c.grant)).toEqual(["g1", "none"]);
    expect(t).toContain(b64url({ alg: "EdDSA" }));
    expect(JSON.parse(atob(t!.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))).n).toBe(minted);
    expect(await auth.fetchToken()).toBe(t);
  });

  it("a /token answer that issued no grant drops the held one (not the JWT): it is not sent again", async () => {
    const o = { grants: true };
    const s = server(o);
    const store = memoryGrantStore();
    const auth = client(s, { grantStore: store, jwtRefreshMarginMs: 600_000 });
    await auth.ready();
    await settle();
    await auth.fetchToken(); // sends g1, gets g2
    o.grants = false;
    await auth.fetchToken(); // sends g2, gets none
    expect(await store.get()).toBeNull();
    await auth.fetchToken();
    await auth.fetchToken({ fresh: true }); // a grant was received once: still `none`
    expect(s.tokenCalls().map((c) => c.grant)).toEqual(["g1", "g2", undefined, "none"]);
  });

  it("past the re-mint budget (a reset during every mint) the token is answered but never cached", async () => {
    const o: { grants: boolean; onToken?: (() => Promise<unknown>) | undefined } = { grants: true };
    const s = server(o);
    const auth = client(s);
    await auth.ready();
    await settle();
    o.onToken = () => auth.request("/update-user", { body: { name: "n" } });
    const t = await auth.fetchToken();
    expect(t).toBeTruthy();
    expect(s.tokenCalls()).toHaveLength(4); // the first mint and 3 re-mints
    o.onToken = undefined;
    const next = await auth.fetchToken();
    expect(s.tokenCalls()).toHaveLength(5); // minted again, not the raced token from the cache
    expect(next).not.toBe(t);
    expect(await auth.fetchToken()).toBe(next);
  });

  it("a fresh call does not join a plain mint in flight; a plain call joins a fresh one", async () => {
    const s = server({ grants: true });
    // Every cached JWT is within the margin: each plain call mints (or joins a mint).
    const auth = client(s, { jwtRefreshMarginMs: 600_000 });
    await auth.ready();
    await settle();
    s.hold();
    const plain = auth.fetchToken();
    await settle();
    const fresh = auth.fetchToken({ fresh: true });
    await settle();
    expect(s.tokenCalls().map((c) => c.grant)).toEqual(["g1", "none"]);
    s.release();
    await Promise.all([plain, fresh]);

    s.hold();
    const fresh2 = auth.fetchToken({ fresh: true });
    await settle();
    const plain2 = auth.fetchToken();
    s.release();
    expect(await plain2).toBe(await fresh2);
    expect(s.tokenCalls()).toHaveLength(3);
  });

  it("a plain mint overtaken by a fresh one never replaces its JWT, and answers the fresh one", async () => {
    const s = server({ grants: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    s.hold();
    const plain = auth.fetchToken();
    await settle();
    // The fresh one is minted after the plain one and answers first.
    const fresh = await auth.fetchToken({ fresh: true });
    s.release();
    expect(await plain).toBe(fresh);
    expect(await auth.fetchToken()).toBe(fresh);
    expect(s.tokenCalls()).toHaveLength(2);
  });

  it("a session change drops the grant", async () => {
    const s = server({ grants: true });
    const store = memoryGrantStore();
    const auth = client(s, { grantStore: store });
    await auth.ready();
    await settle();
    await auth.signInEmail({ email: "x@y.z", password: "p" });
    expect(await store.get()).toBeNull();
    await auth.fetchToken();
    expect(s.tokenCalls().at(-1)!.grant).toBeUndefined();
  });

  it("grantHeader: native sends it; on the web only same-origin or `always`; `never` never", async () => {
    const never = server({ grants: true });
    const a = client(never, { grantHeader: "never" });
    await a.ready();
    await settle();
    await a.fetchToken();
    await a.fetchToken({ fresh: true });
    expect(never.tokenCalls().map((c) => c.grant)).toEqual([undefined, undefined]);

    (globalThis as { location?: unknown }).location = { origin: "https://web.example.com" };
    const cross = server({ grants: true });
    const b = client(cross);
    await b.ready();
    await settle();
    await b.fetchToken();
    expect(cross.tokenCalls()[0]!.grant).toBeUndefined();
    const always = server({ grants: true });
    const c = client(always, { grantHeader: "always" });
    await c.ready();
    await settle();
    await c.fetchToken();
    expect(always.tokenCalls()[0]!.grant).toBe("g1");

    (globalThis as { location?: unknown }).location = { origin: "https://app.example.com" };
    const same = server({ grants: true });
    const d = client(same);
    await d.ready();
    await settle();
    await d.fetchToken();
    expect(same.tokenCalls()[0]!.grant).toBe("g1");
  });

  it("on the web, a network or CORS failure with the header is retried once without it, which then stops", async () => {
    (globalThis as { location?: unknown }).location = { origin: "https://app.example.com" };
    const s = server({ grants: true, failWithGrant: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    const t = await auth.fetchToken();
    expect(t).toBeTruthy();
    await auth.fetchToken({ fresh: true });
    expect(s.tokenCalls().map((c) => c.grant)).toEqual(["g1", undefined, undefined]);
  });

  for (const [what, n] of [["the retry too", 2], ["not the retry", 1]] as const) {
    it(`on the web, a network failure of the first /token after a reset (${what}) does not turn the header off`, async () => {
      (globalThis as { location?: unknown }).location = { origin: "https://app.example.com" };
      const s = server({ grants: true });
      const auth = client(s);
      await auth.ready();
      await settle();
      await auth.request("/update-user", { body: { name: "New" } });
      s.down(n);
      if (n === 2) await expect(auth.fetchToken()).rejects.toThrow("Failed to fetch");
      await auth.fetchToken();
      await auth.fetchToken({ fresh: true });
      const sent = s.tokenCalls().map((c) => c.grant);
      expect(sent).toEqual(n === 2 ? ["none", undefined, "none", "none"] : ["none", undefined, "none"]);
    });
  }

  it("on native, a network failure with the header throws and keeps the grant", async () => {
    const s = server({ grants: true, failWithGrant: true });
    const auth = client(s);
    await auth.ready();
    await settle();
    await expect(auth.fetchToken()).rejects.toThrow("Failed to fetch");
    expect(s.tokenCalls().map((c) => c.grant)).toEqual(["g1"]);
  });
});

/**
 * An Ember Worker in refresh mode at its worst for a client that has just written: a bare `/token` or `/get-session` finds
 * the grant from before the write in the Worker's cache, however often it asks. A grant sent, `none` and
 * `disableCookieCache` do as in packages/auth (test/refresh-shards.test.ts has the real one).
 */
function lateWorker() {
  const now = { name: "Old", down: 0, refused: false, grants: true, hold: undefined as Promise<void> | undefined };
  const refused = { upTo: 0 };
  const sent: Array<[path: string, how: string]> = [];
  const json = (data: unknown, headers: Record<string, string> = {}, status = 200) => new Response(JSON.stringify(data), { status, headers });
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/auth", "");
    if (path === "/api/mutation") {
      const token = new Headers(init?.headers).get("authorization")!.slice(7);
      return claims(token).n <= refused.upTo ? json({ ok: false, error: { code: "unauthenticated", message: "access revoked", revoked: true } }, {}, 400) : json({ ok: true, value: claims(token).name });
    }
    if (path === "/update-user") {
      now.name = (JSON.parse(String(init!.body)) as { name: string }).name;
      return json({ status: true }, { "set-auth-grant": "" });
    }
    const header = (init!.headers as Record<string, string>)["x-ember-grant"];
    const query = url.searchParams.get("disableCookieCache") === "true";
    const how = header === "none" ? "none" : header ? "grant" : query ? "query" : "bare";
    sent.push([path, header && query ? `${how} and query` : how]);
    if (now.down > 0 && now.down--) throw new TypeError("Failed to fetch");
    if (now.refused && header) throw new TypeError("Failed to fetch");
    const name = how === "grant" ? header!.slice(2) : how === "bare" ? "Old" : now.name;
    const wait = how === "grant" ? undefined : now.hold;
    if (wait) now.hold = undefined;
    await wait;
    const token = `${b64url({})}.${b64url({ sub: "u1", name, n: ++minted, exp: Math.floor(NOW / 1000) + 300 })}.sig`;
    const grant: Record<string, string> = now.grants ? { "set-auth-grant": `g:${name}` } : {};
    return path === "/token" ? json({ token }, grant) : json({ user: { id: "u1", name }, session: { userId: "u1" } }, { ...grant, "set-auth-jwt": token });
  }) as typeof globalThis.fetch;
  return { now, sent, fetch, refuse: (token: string) => void (refused.upTo = claims(token).n), how: (path = "/token") => sent.filter(([p]) => p === path).map(([, h]) => h) };
}
const claims = (token: string | null) => JSON.parse(atob(token!.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { name: string; n: number };

describe("EmberAuthClient on the web, when requests with the grant header fail", () => {
  /** The time that passes, which no setting of the device's clock changes. */
  let up = 0;
  /** A page signed in. `ask`: every `fetchToken()` asks the server. */
  async function page(o: Partial<EmberAuthClientOptions> & { ask?: boolean; launched?: boolean } = {}) {
    (globalThis as { location?: unknown }).location = { origin: "https://app.example.com" };
    const w = lateWorker();
    const clock = { now: NOW };
    vi.spyOn(performance, "now").mockImplementation(() => up);
    const pass = (ms: number) => void ((clock.now += ms), (up += ms));
    const { ask = true, launched = true, ...opts } = o;
    const auth = createEmberAuthClient({ url: "https://app.example.com", fetch: w.fetch, tokenStore: { get: async () => "sess-1", set: async () => {}, clear: async () => {} }, now: () => clock.now, ...(ask && { jwtRefreshMarginMs: 400_000 }), ...opts });
    if (launched) await auth.getSession();
    w.sent.length = 0;
    const client = new EmberClient({ url: "https://app.example.com", WebSocket: null, connectivity: null, defaultShard: "org:a", fetch: w.fetch, auth: auth.fetchToken });
    const write = (name = "New") => auth.request("/update-user", { body: { name } });
    return { ...w, clock, pass, auth, client, write };
  }
  type Page = Awaited<ReturnType<typeof page>>;
  const save = unsafeRef<"mutation">("notes:save");

  describe("one failure never reaches the caller", () => {
    it.each<[string, (p: Page) => Promise<unknown>, string[]]>([
      ["a renewal", async (p) => (await p.auth.fetchToken(), (p.now.down = 1), p.auth.fetchToken()), ["grant", "grant", "bare"]],
      ["a fresh token", async (p) => ((p.now.down = 1), p.auth.fetchToken({ fresh: true })), ["none", "query"]],
      ["the app's own getSession()", async (p) => ((p.now.down = 1), p.auth.getSession()), []],
      ["a write over HTTP whose token has ended", async (p) => ((p.now.down = 1), mutateOverHttp(p.client, save, {})), ["grant", "bare"]],
      ["the first token after a write", async (p) => (await p.write(), (p.now.down = 1), p.auth.fetchToken()), ["none", "query"]],
      ["getSession() after a write", async (p) => (await p.write(), (p.now.down = 1), p.auth.getSession()), []],
    ])("%s", async (_, run, token) => {
      const p = await page();
      await run(p);
      expect(p.how()).toEqual(token);
      p.client.close();
    });

    it("a write over HTTP refused as revoked: the fresh token it asks for", async () => {
      const p = await page({ ask: false });
      p.refuse((await p.auth.fetchToken())!);
      p.now.down = 1;
      await mutateOverHttp(p.client, save, {});
      expect(p.how()).toEqual(["none", "query"]);
      p.client.close();
    });

    it("a page loaded with a stored grant", async () => {
      const grantStore = memoryGrantStore();
      await grantStore.set("g:Old");
      const p = await page({ grantStore, launched: false, validateOnLoad: false });
      p.now.down = 1;
      await mutateOverHttp(p.client, save, {});
      expect(p.how()).toEqual(["grant", "bare"]);
      p.client.close();
    });
  });

  describe("after its own write, no failures bring back what was before it", () => {
    for (const failures of [1, 2, 3, 4])
      it(`${failures} of them: the token`, async () => {
        const p = await page();
        await p.write();
        p.now.down = failures;
        let token: string | null = null;
        for (let i = 0; !token; i++) token = await p.auth.fetchToken().catch((e: Error) => (expect(e.message).toBe("Failed to fetch"), expect(i).toBeLessThan(4), null));
        expect(claims(token).name).toBe("New");
        expect(claims(await p.auth.fetchToken()).name).toBe("New");
        expect(p.how()).not.toContain("bare");
      });

    it("nor a failure after the first answer: the session, a token, while the Worker may hold the old grant", async () => {
      const p = await page();
      await p.write();
      await p.auth.fetchToken();
      p.now.down = 1;
      expect((await p.auth.getSession())!.user).toMatchObject({ name: "New" });
      p.now.down = 1;
      expect(claims(await p.auth.fetchToken()).name).toBe("New");
      expect(p.how()).toEqual(["none", "grant", "query"]);
      expect(p.how("/get-session")).toEqual(["grant", "query"]);
      // `feedMaxAge` is 60 s at most, and clocks are 1 s apart: then the Worker refuses that grant, and answers a bare call itself.
      p.pass(61_000);
      p.now.down = 1;
      await p.auth.fetchToken();
      p.pass(4_000);
      p.now.down = 1;
      await p.auth.fetchToken();
      expect(p.how().slice(3)).toEqual(["grant", "query", "grant", "bare"]);
    });

    it.each([["back an hour", -3_600_000], ["forward two minutes", 120_000]])("nor with the device's clock set %s after the write, and no longer than that", async (_, by) => {
      const p = await page({ grantHeader: "never" });
      await p.write();
      p.clock.now += by;
      expect(claims(await p.auth.fetchToken()).name).toBe("New");
      p.pass(65_000);
      p.clock.now = NOW + 65_000;
      await p.auth.fetchToken();
      expect(p.how()).toEqual(["query", "bare"]);
    });

    it("a `/get-session` answered without the header does not end the `none`; a `/token` that brought no grant neither", async () => {
      const p = await page();
      await p.write();
      p.now.down = 1;
      expect((await p.auth.getSession())!.user).toMatchObject({ name: "New" });
      p.now.grants = false;
      p.now.down = 1;
      await p.auth.fetchToken();
      p.now.grants = true;
      await p.auth.fetchToken();
      await p.auth.fetchToken();
      expect(p.how("/get-session")).toEqual(["none", "query"]);
      expect(p.how()).toEqual(["none", "query", "none", "grant"]);
    });

    it("where the header is off (an option, another origin, refused), the Auth object is asked by the query", async () => {
      const off = await page({ grantHeader: "never" });
      const refused = await page();
      refused.now.refused = true;
      await refused.auth.fetchToken();
      for (const p of [off, refused]) {
        p.sent.length = 0;
        await p.write();
        expect(claims(await p.auth.fetchToken()).name).toBe("New");
        expect((await p.auth.getSession())!.user).toMatchObject({ name: "New" });
        p.pass(65_000);
        await p.auth.fetchToken();
        expect(p.sent).toEqual([["/token", "query"], ["/get-session", "query"], ["/token", "bare"]]);
      }
    });

    it("where the header is off, a fresh token is asked by the query too, at any time", async () => {
      const p = await page({ grantHeader: "never" });
      await p.auth.fetchToken({ fresh: true });
      await p.auth.fetchToken();
      expect(p.how()).toEqual(["query", "bare"]);
    });

    it("where the header is on and no grant was seen yet, a fresh token is asked by the query too", async () => {
      const p = await page({ launched: false, validateOnLoad: false });
      await p.auth.fetchToken({ fresh: true });
      await p.auth.fetchToken();
      expect(p.how()).toEqual(["query", "grant"]);
    });

    it.each<[string, () => void]>([
      ["is not declared", () => void Reflect.deleteProperty(globalThis, "performance")],
      ["is undefined", () => vi.stubGlobal("performance", undefined)],
      ["has no now()", () => vi.stubGlobal("performance", {})],
    ])("where `performance` %s, the time is the device's", async (_, without) => {
      const own = Object.getOwnPropertyDescriptor(globalThis, "performance")!;
      const p = await page({ grantHeader: "never" });
      const at = Date.now();
      const date = vi.spyOn(Date, "now").mockReturnValue(at);
      try {
        without();
        await p.write();
        date.mockReturnValue(at + 61_000);
        await p.auth.fetchToken();
        date.mockReturnValue(at + 65_000);
        await p.auth.fetchToken();
      } finally {
        Object.defineProperty(globalThis, "performance", own);
      }
      expect(p.how()).toEqual(["query", "bare"]);
    });

    it("the query of the caller stays, and is not given twice", async () => {
      const p = await page({ grantHeader: "never" });
      const asked: string[] = [];
      const auth = createEmberAuthClient({ url: "https://app.example.com", grantHeader: "never", validateOnLoad: false, tokenStore: { get: async () => "sess-1", set: async () => {}, clear: async () => {} }, fetch: ((url: string, init: RequestInit) => (asked.push(new URL(url).search), p.fetch(url, init))) as typeof fetch });
      await auth.request("/get-session", { query: { disableRefresh: "true" } });
      await auth.request("/update-user", { body: { name: "New" } });
      await auth.request("/get-session", { query: { disableRefresh: "true", disableCookieCache: "true" } });
      await auth.request("/get-session", { query: { disableRefresh: "true" } });
      expect(asked).toEqual(["?disableRefresh=true", "", "?disableRefresh=true&disableCookieCache=true", "?disableRefresh=true&disableCookieCache=true"]);
    });
  });

  it("a header refused from some time on: every call is answered, without a reload, also after a write", async () => {
    const p = await page();
    await p.auth.fetchToken();
    p.now.refused = true;
    for (let i = 0; i < 3; i++) await p.auth.fetchToken();
    await p.write();
    for (let i = 0; i < 3; i++) expect(claims(await p.auth.fetchToken()).name).toBe("New");
    // And it is sent again as soon as it is let through.
    p.now.refused = false;
    p.sent.length = 0;
    await p.auth.fetchToken();
    expect(p.how()).toEqual(["grant"]);
  });

  it("a header that got through while another request was tried without it stays on", async () => {
    const p = await page();
    let release!: () => void;
    p.now.hold = new Promise<void>((r) => (release = r));
    p.now.down = 1;
    const session = p.auth.request("/get-session"); // fails with its grant, and waits without it
    await vi.waitFor(() => expect(p.how("/get-session")).toEqual(["grant", "bare"]));
    await p.auth.request("/token"); // answered with the header
    release();
    await session;
    await p.auth.request("/token");
    expect(p.how()).toEqual(["grant", "grant"]);
  });
});
