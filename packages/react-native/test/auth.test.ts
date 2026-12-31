import { describe, expect, it, vi } from "vitest";
import { FUNCTION_SHARD, type FunctionReference } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { AuthError, bindEmberAuth, createEmberAuthClient, createEmberClient, isRateLimited, secureTokenStore, unsafeRef, type EmberAuthClient } from "../src/index.ts";
import { jwtPayload } from "../src/auth.ts";
import { fakeSecureStore } from "./fakes.ts";

const b64url = (o: unknown) => btoa(JSON.stringify(o)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const makeJwt = (sub: string, expSec: number) => `${b64url({ alg: "EdDSA" })}.${b64url({ sub, exp: expSec })}.sig`;

/** A tiny Better Auth (bearer + jwt plugins) over fetch. */
function fakeAuthServer(opts: { now: () => number; jwtOnSession?: boolean; jwtOnSignIn?: boolean | "other" }) {
  const users = new Map<string, { id: string; email: string; name: string; password: string }>();
  const sessions = new Map<string, string>(); // session token -> user id
  const calls: Array<{ method: string; path: string; headers: Record<string, string>; body: any }> = [];
  let n = 0;
  const limited: { wait?: number; code?: string } = {};
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname.replace("/api/auth", "");
    calls.push({ method: init?.method ?? "GET", path, headers, body });
    // Better Auth's rate limiter: no `code` (a plugin's 429 may have one), and a header of its own.
    if (limited.wait !== undefined) return new Response(JSON.stringify({ message: "Too many requests. Please try again later.", code: limited.code }), { status: 429, headers: { "x-retry-after": String(limited.wait) } });
    const bearer = headers.authorization?.replace(/^Bearer /, "");
    const userId = bearer ? sessions.get(bearer) : undefined;
    const json = (status: number, data: unknown, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });
    if (init?.method === "POST" && headers.origin !== "https://app.example.com") return json(403, { code: "INVALID_ORIGIN", message: "Invalid origin" });
    switch (path) {
      case "/sign-up/email": {
        const id = `u${++n}`;
        users.set(body.email, { id, email: body.email, name: body.name, password: body.password });
        const token = `sess-${id}-${n}`;
        sessions.set(token, id);
        return json(200, { token, user: { id, email: body.email, name: body.name } }, { "set-auth-token": token });
      }
      case "/sign-in/email": {
        const u = users.get(body.email);
        if (!u || u.password !== body.password) return json(401, { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" });
        const token = `sess-${u.id}-${++n}`;
        sessions.set(token, u.id);
        const jwt: Record<string, string> = opts.jwtOnSignIn ? { "set-auth-jwt": makeJwt(opts.jwtOnSignIn === "other" ? "someone-else" : u.id, Math.floor(opts.now() / 1000) + 300) } : {};
        return json(200, { redirect: false, token, user: { id: u.id, email: u.email, name: u.name } }, { "set-auth-token": token, ...jwt });
      }
      case "/get-session": {
        if (!userId) return json(200, null);
        const u = [...users.values()].find((x) => x.id === userId)!;
        // Better Auth's jwt plugin: a fresh JWT on every get-session, in `set-auth-jwt`.
        const extra: Record<string, string> = opts.jwtOnSession ? { "set-auth-jwt": makeJwt(userId, Math.floor(opts.now() / 1000) + 300) } : {};
        return json(200, { user: { id: u.id, email: u.email, name: u.name }, session: { userId } }, extra);
      }
      case "/token":
        if (!userId) return json(401, { code: "UNAUTHORIZED", message: "Unauthorized" });
        return json(200, { token: makeJwt(userId, Math.floor(opts.now() / 1000) + 300) });
      case "/sign-out":
        if (bearer) sessions.delete(bearer);
        return json(200, { success: true });
    }
    return json(404, { code: "NOT_FOUND", message: "?" });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls, sessions, users, limited };
}

function setup(store = fakeSecureStore(), o: { jwtOnSession?: boolean; jwtOnSignIn?: boolean | "other" } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const server = fakeAuthServer({ now, ...o });
  const make = () =>
    createEmberAuthClient({
      url: "https://app.example.com/",
      fetch: server.fetch,
      tokenStore: secureTokenStore({ secureStore: store }),
      now,
    });
  return { server, store, make, advance: (ms: number) => void (clock += ms) };
}

describe("EmberAuthClient", () => {
  it("signs up/in, keeps the session token in SecureStore and mints cached JWTs", async () => {
    const { server, store, make, advance } = setup();
    const auth = make();
    await auth.ready();
    expect(auth.getState()).toEqual({ status: "signedOut", user: null });
    expect(await auth.fetchToken()).toBeNull();

    const changes = vi.fn();
    auth.onIdentityChange(changes);
    const user = await auth.signUpEmail({ email: "ada@x.dev", password: "pw-123456", name: "Ada" });
    expect(user).toMatchObject({ email: "ada@x.dev" });
    expect(auth.getState()).toMatchObject({ status: "signedIn", user: { id: "u1" } });
    expect(store.map.get("ember.session")).toBe([...server.sessions.keys()][0]);
    expect(changes).toHaveBeenCalledTimes(1);
    const signUpCall = server.calls.find((c) => c.path === "/sign-up/email")!;
    expect(signUpCall.headers.origin).toBe("https://app.example.com");

    const [a, b] = await Promise.all([auth.fetchToken(), auth.fetchToken()]);
    expect(a).toBe(b);
    expect(server.calls.filter((c) => c.path === "/token")).toHaveLength(1);
    expect(server.calls.find((c) => c.path === "/token")!.headers.authorization).toMatch(/^Bearer sess-/);
    // Cached until 30 s before exp (300 s).
    advance(260_000);
    expect(await auth.fetchToken()).toBe(a);
    advance(20_000);
    expect(await auth.fetchToken()).not.toBe(a);
    expect(server.calls.filter((c) => c.path === "/token")).toHaveLength(2);
  });

  it("restores the session after a restart and validates it", async () => {
    const { store, make } = setup();
    const first = make();
    await first.signUpEmail({ email: "bo@x.dev", password: "pw-123456", name: "Bo" });

    const second = make();
    const states: string[] = [];
    second.subscribe(() => states.push(second.getState().status + (second.getState().user ? "+user" : "")));
    const changes = vi.fn();
    second.onIdentityChange(changes);
    await second.ready();
    expect(second.getState().status).toBe("signedIn");
    await vi.waitFor(() => expect(second.getState().user).toMatchObject({ email: "bo@x.dev" }));
    expect(states).toEqual(["signedIn", "signedIn+user"]);
    expect(changes).not.toHaveBeenCalled();
    expect(store.map.size).toBe(1);
  });

  it("a revoked session signs out locally (get-session null / token 401)", async () => {
    const { server, store, make } = setup();
    const auth = make();
    await auth.signUpEmail({ email: "cy@x.dev", password: "pw-123456", name: "Cy" });
    const changes = vi.fn();
    auth.onIdentityChange(changes);
    server.sessions.clear(); // revoked elsewhere
    expect(await auth.fetchToken()).toBeNull();
    expect(auth.getState().status).toBe("signedOut");
    expect(store.map.size).toBe(0);
    expect(changes).toHaveBeenCalledTimes(1);

    await auth.signInEmail({ email: "cy@x.dev", password: "pw-123456" });
    server.sessions.clear();
    expect(await auth.getSession()).toBeNull();
    expect(auth.getState().status).toBe("signedOut");
  });

  it("sign-in errors are AuthErrors and do not change the state", async () => {
    const { make } = setup();
    const auth = make();
    const err = await auth.signInEmail({ email: "nobody@x.dev", password: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err).toMatchObject({ status: 401, code: "INVALID_EMAIL_OR_PASSWORD" });
    expect(auth.getState().status).toBe("signedOut");
  });

  it("a 429 is told by `isRateLimited`, with the wait of X-Retry-After, keeps the code it had, and signs nobody out (#289)", async () => {
    const { server, store, make } = setup();
    const auth = make();
    server.limited.wait = 7;
    const refused = await auth.signInEmail({ email: "eve@x.dev", password: "pw-123456" }).catch((e) => e);
    expect(refused).toBeInstanceOf(AuthError);
    expect(isRateLimited(refused)).toBe(true);
    expect(refused).toMatchObject({ status: 429, code: "HTTP_429", message: "Too many requests. Please try again later.", data: { retryAfterMs: 7000 } });
    server.limited.code = "TOO_MANY_ATTEMPTS";
    const plugins = await auth.signInEmail({ email: "eve@x.dev", password: "pw-123456" }).catch((e) => e);
    expect([plugins.code, isRateLimited(plugins)]).toEqual(["TOO_MANY_ATTEMPTS", true]);
    expect(auth.getState().status).toBe("signedOut");

    delete server.limited.wait;
    delete server.limited.code;
    const wrong = await auth.signInEmail({ email: "eve@x.dev", password: "pw-123456" }).catch((e) => e);
    expect([wrong.code, isRateLimited(wrong), wrong.data]).toEqual(["INVALID_EMAIL_OR_PASSWORD", false, undefined]);
    await auth.signUpEmail({ email: "eve@x.dev", password: "pw-123456", name: "Eve" });
    const kept = store.map.get("ember.session");
    server.limited.wait = 3;
    await expect(auth.fetchToken({ fresh: true })).rejects.toMatchObject({ rateLimited: true, data: { retryAfterMs: 3000 } });
    await expect(auth.getSession()).rejects.toMatchObject({ rateLimited: true });
    expect(auth.getState()).toMatchObject({ status: "signedIn", user: { email: "eve@x.dev" } });
    expect(store.map.get("ember.session")).toBe(kept);
    delete server.limited.wait;
    expect(await auth.fetchToken()).toEqual(expect.any(String));
  });

  it("a revoked JWT that this client keeps, and a 429 longer than EmberClient's tries: another one is asked for when the wait is over (#289)", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    try {
      const revoked = new Set<string>();
      const ember = new FakeEmberServer({ verify: (t) => ({ subject: jwtPayload(t)!.sub as string }), revoked: (t) => revoked.has(t), queries: { "users:me": (_db, _args, ctx) => ctx.identity?.subject ?? null } });
      const server = fakeAuthServer({ now: Date.now });
      const auth = createEmberAuthClient({ url: "https://app.example.com/", fetch: server.fetch, tokenStore: secureTokenStore({ secureStore: fakeSecureStore() }) });
      await auth.signUpEmail({ email: "flo@x.dev", password: "pw-123456", name: "Flo" });
      const client = createEmberClient({ url: "https://app.example.com", auth, WebSocket: ember.WebSocket, connectivity: null, storage: "memory", heartbeat: false, defaultShard: "global:main", onError: () => {} });
      let value: unknown;
      client.subscribe(unsafeRef<"query">("users:me"), {}, {}, (s) => (value = s.value));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(value).toBe("u1");
      const first = (await auth.fetchToken())!;
      revoked.add(first);
      server.limited.wait = 70;
      ember.revokeSockets();
      await vi.advanceTimersByTimeAsync(69_000);
      delete server.limited.wait;
      await vi.advanceTimersByTimeAsync(3_000);
      const last = ember.history.at(-1)!.sent.flatMap((m) => (typeof m === "object" && (m.t === "auth" || m.t === "hello") ? [m.token] : [])).at(-1);
      expect([value, typeof last, last === first]).toEqual(["u1", "string", false]);
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sign-out revokes on the server and clears the store; bindEmberAuth re-auths the client", async () => {
    const { server, store, make } = setup();
    const auth = make();
    const client = { setAuth: vi.fn() };
    const unbind = bindEmberAuth(client, auth);
    await auth.ready();
    expect(client.setAuth).not.toHaveBeenCalled();
    await auth.signUpEmail({ email: "di@x.dev", password: "pw-123456", name: "Di" });
    expect(client.setAuth).toHaveBeenCalledTimes(1);
    expect(client.setAuth).toHaveBeenLastCalledWith(auth.fetchToken);
    await auth.signOut();
    expect(server.sessions.size).toBe(0);
    expect(store.map.size).toBe(0);
    expect(client.setAuth).toHaveBeenCalledTimes(2);
    // As the app would sign out by itself: no source, so the client empties its snapshot cache.
    expect(client.setAuth).toHaveBeenLastCalledWith(undefined);
    unbind();
    await auth.signInEmail({ email: "di@x.dev", password: "pw-123456" });
    expect(client.setAuth).toHaveBeenCalledTimes(2);

    const initial = { setAuth: vi.fn() };
    bindEmberAuth(initial, auth, { initial: true });
    expect(initial.setAuth).toHaveBeenCalledTimes(1);
  });

  it("concurrent get-session calls share one request; fetchToken waits for it and uses its set-auth-jwt", async () => {
    for (const jwtOnSession of [true, false]) {
      const store = fakeSecureStore();
      const first = setup(store, { jwtOnSession });
      const a = first.make();
      await a.signUpEmail({ email: "ana@x.dev", password: "pw123456", name: "Ana" });
      // A restart: the stored session is validated on load while the client asks for its first token.
      const again = setup(store, { jwtOnSession });
      for (const [k, v] of first.server.sessions) again.server.sessions.set(k, v);
      for (const [k, v] of first.server.users) again.server.users.set(k, v);
      const b = again.make();
      const [t1, t2, s1, s2] = await Promise.all([b.fetchToken(), b.fetchToken(), b.getSession(), b.getSession()]);
      expect(t1).toBe(t2);
      expect(t1).toMatch(/\./);
      expect(s1).toBe(s2);
      const paths = again.server.calls.map((c) => c.path);
      expect(paths.filter((p) => p === "/get-session")).toHaveLength(1);
      // With the header the token came with the session; without it, /token is asked once.
      expect(paths.filter((p) => p === "/token")).toHaveLength(jwtOnSession ? 0 : 1);
    }
  });
});

describe("JWT from the answer that starts a session", () => {
  async function signedUpThenIn(jwtOnSignIn: boolean | "other") {
    const { server, make } = setup(fakeSecureStore(), { jwtOnSignIn });
    const auth = make();
    await auth.ready();
    await auth.signUpEmail({ email: "a@x.io", password: "pw-123456", name: "A" });
    await auth.signOut();
    await auth.signInEmail({ email: "a@x.io", password: "pw-123456" });
    const before = server.calls.filter((c) => c.path === "/token").length;
    const t = await auth.fetchToken();
    return { t, tokenCalls: server.calls.filter((c) => c.path === "/token").length - before };
  }

  it("`set-auth-jwt` on sign-in is kept: the first fetchToken() needs no /token round trip", async () => {
    const { t, tokenCalls } = await signedUpThenIn(true);
    expect(tokenCalls).toBe(0);
    expect(JSON.parse(atob(t!.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")))).toMatchObject({ sub: "u1" });
  });

  it("one for another subject is not kept (/token is asked)", async () => {
    const { t, tokenCalls } = await signedUpThenIn("other");
    expect(tokenCalls).toBe(1);
    expect(t).toBeTruthy();
  });

  it("installed before identity listeners run: a listener's fetchToken() needs no /token either", async () => {
    const { server, make } = setup(fakeSecureStore(), { jwtOnSignIn: true });
    const auth = make();
    await auth.ready();
    await auth.signUpEmail({ email: "a@x.io", password: "pw-123456", name: "A" });
    await auth.signOut();
    const before = server.calls.filter((c) => c.path === "/token").length;
    const got: Array<Promise<string | null>> = [];
    const off = auth.onIdentityChange(() => got.push(auth.fetchToken()));
    await auth.signInEmail({ email: "a@x.io", password: "pw-123456" });
    off();
    expect(got.length).toBe(1);
    expect(await got[0]).toBeTruthy();
    expect(server.calls.filter((c) => c.path === "/token").length - before).toBe(0);
  });

  it("without the header, /token as before", async () => {
    const { tokenCalls } = await signedUpThenIn(false);
    expect(tokenCalls).toBe(1);
  });
});

describe("races and bindings", () => {
  const subOf = (t: string | null) => JSON.parse(atob(t!.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))).sub as string;

  it("a set-auth-jwt answering the previous session is not installed for the session signed in meanwhile", async () => {
    const store = fakeSecureStore();
    const { server } = setup(store, { jwtOnSession: true });
    // `/get-session` answers wait until released.
    const held: Array<() => void> = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await server.fetch(input, init);
      if (new URL(String(input)).pathname.endsWith("/get-session")) await new Promise<void>((r) => held.push(r));
      return res;
    }) as typeof globalThis.fetch;
    const auth = createEmberAuthClient({ url: "https://app.example.com/", fetch, tokenStore: secureTokenStore({ secureStore: store }), validateOnLoad: false, now: () => 1_800_000_000_000 });
    await auth.signUpEmail({ email: "ana@x.dev", password: "pw-123456", name: "Ana" });
    await auth.signUpEmail({ email: "bob@x.dev", password: "pw-123456", name: "Bob" });
    await auth.signOut();
    await auth.signInEmail({ email: "ana@x.dev", password: "pw-123456" });
    // Ana's get-session is on its way (its answer will carry a JWT for Ana)…
    const session = auth.getSession();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // …while Bob signs in.
    await auth.signOut();
    await auth.signInEmail({ email: "bob@x.dev", password: "pw-123456" });
    held[0]!();
    await session;
    const bob = [...server.users.values()].find((u) => u.email === "bob@x.dev")!.id;
    expect(subOf(await auth.fetchToken())).toBe(bob);
  });

  it("a sign-in over another user's session: nothing of that one is shown while the new token is asked for (#1122)", async () => {
    const ember = new FakeEmberServer({ verify: (t) => ({ subject: jwtPayload(t)!.sub as string }), queries: { "users:me": (_db, _args, ctx) => ctx.identity?.subject ?? null } });
    const server = fakeAuthServer({ now: Date.now });
    /** `/token` answers only once this is over. */
    let held = Promise.resolve();
    const fetch: typeof globalThis.fetch = async (input, init) => (String(input).endsWith("/token") && (await held), server.fetch(input, init));
    const store = secureTokenStore({ secureStore: fakeSecureStore() });
    const make = () => createEmberAuthClient({ url: "https://app.example.com/", fetch, tokenStore: store, validateOnLoad: false });
    const first = make();
    await first.signUpEmail({ email: "ana@x.dev", password: "pw-123456", name: "Ana" });
    // A restart, too: who the stored session is of is not known then.
    for (const auth of [first, make()]) {
      await auth.ready();
      if (auth === first) expect(auth.getState().user?.id).toBe("u1");
      else expect(auth.getState()).toEqual({ status: "signedIn", user: null });
      const client = createEmberClient({ url: "https://app.example.com", auth, WebSocket: ember.WebSocket, connectivity: null, storage: "memory", heartbeat: false, defaultShard: "global:main" });
      const setAuth = vi.spyOn(client, "setAuth");
      const seen = (into: unknown[]) => client.subscribe(unsafeRef<"query">("users:me"), {}, {}, (s) => into.push(s.status === "loading" ? "loading" : s.value));
      const shown: unknown[] = [];
      seen(shown);
      await vi.waitFor(() => expect(shown.at(-1)).toBe("u1"));
      let answer!: () => void;
      held = new Promise((r) => (answer = r));
      const bob = (await auth.signUpEmail({ email: `bob${ember.history.length}@x.dev`, password: "pw-123456", name: "Bob" }))!;
      const late: unknown[] = [];
      seen(late);
      expect([shown.at(-1), late]).toEqual(["loading", []]);
      answer();
      await vi.waitFor(() => expect([shown.at(-1), late.at(-1)]).toEqual([bob.id, bob.id]));
      expect(late).not.toContain("u1");
      // The same person signs in again: what is on the screen stays.
      const before = shown.length;
      await auth.signInEmail({ email: bob.email, password: "pw-123456" });
      expect(setAuth.mock.calls.map((c) => c[1])).toEqual([{ otherPerson: true }, undefined]);
      expect(shown.slice(before)).not.toContain("loading");
      await client.close();
      if (auth === first) await store.set([...server.sessions.keys()].find((t) => server.sessions.get(t) === "u1")!);
    }
  });

  /** Ana signed in on an app whose socket shows her, `/token` answering when `gate.held` resolves. */
  async function anaOnScreen() {
    const now = Date.now;
    const server = fakeAuthServer({ now });
    const ember = new FakeEmberServer({ verify: (t) => ({ subject: String(jwtPayload(t)!.sub) }), queries: { "users:me": (_db, _args, ctx) => ctx.identity?.subject ?? null } });
    const gate: { held?: Promise<void> | undefined; open(): void } = { open: () => undefined };
    const hold = () => void (gate.held = new Promise((r) => (gate.open = r)));
    const fetch: typeof globalThis.fetch = async (input, init) => (String(input).endsWith("/token") && (await gate.held), server.fetch(input, init));
    const store = secureTokenStore({ secureStore: fakeSecureStore() });
    const make = () => createEmberAuthClient({ url: "https://app.example.com/", fetch, tokenStore: store, validateOnLoad: false });
    const show = async (auth: ReturnType<typeof make>, bind = true) => {
      const client = createEmberClient({ url: "https://app.example.com", auth: bind ? auth : auth.fetchToken, WebSocket: ember.WebSocket, connectivity: null, storage: "memory", heartbeat: false, defaultShard: "global:main" });
      const seen = () => {
        const into: unknown[] = [];
        client.subscribe(unsafeRef<"query">("users:me"), {}, {}, (s) => into.push(s.status === "loading" ? "loading" : s.value));
        return into;
      };
      const shown = seen();
      await vi.waitFor(() => expect(shown.at(-1)).toBe("u1"));
      return { client, setAuth: vi.spyOn(client, "setAuth"), seen, shown };
    };
    const first = make();
    await first.signUpEmail({ email: "ana@x.dev", password: "pw-123456", name: "Ana" });
    const [ana, bob] = [{ email: "ana@x.dev", password: "pw-123456" }, { email: "bob@x.dev", password: "pw-123456", name: "Bob" }];
    return { first, make, show, hold, gate, ana, bob };
  }

  it("the same person signs in again before it is known whose the stored session is: what is on the screen stays", async () => {
    const { make, show, ana } = await anaOnScreen();
    const auth = make(); // a restart
    await auth.ready();
    const { client, setAuth, shown, seen } = await show(auth);
    expect(auth.getState()).toEqual({ status: "signedIn", user: null });
    await auth.signInEmail(ana);
    expect(setAuth.mock.calls).toEqual([[auth.fetchToken]]);
    expect([shown, seen()]).toEqual([["u1"], ["u1"]]);
    await client.close();
  });

  it("a plain listener that asks for something as somebody else signs in is not given what the one before had", async () => {
    const { first, show, hold, gate, bob } = await anaOnScreen();
    const { client, seen } = await show(first);
    let late: unknown[] | undefined;
    first.subscribe(() => (late ??= seen()));
    hold();
    await first.signUpEmail(bob);
    expect(late).toEqual([]);
    gate.open();
    await vi.waitFor(() => expect(late!.at(-1)).toBe("u2"));
    expect(late).not.toContain("u1");
    await client.close();
  });

  it("a listener of the session that throws leaves the plain ones told", async () => {
    const { first, bob } = await anaOnScreen();
    first.onIdentityChange(() => {
      throw new Error("the app's");
    });
    const told = vi.fn();
    first.subscribe(told);
    await expect(first.signUpEmail(bob)).rejects.toThrow("the app's");
    expect([told.mock.calls.length, first.getState().user?.id]).toEqual([1, "u2"]);
  });

  it("a sign-out reaches the screen before the client: what it shows gets no error of who is not signed in", async () => {
    const { first: auth, show, bob } = await anaOnScreen();
    const { client } = await show(auth);
    // In the shard of whoever is signed in (`shard: { user: fromAuth("sub") }`).
    const mine = { ...unsafeRef<"query">("users:me"), [FUNCTION_SHARD]: { kind: "user", fromClaim: "sub" } } as unknown as FunctionReference<"query", "public", Record<string, never>, string | null>;
    const shown: unknown[] = [];
    const off = client.subscribe(mine, {}, {}, (s) => shown.push(s.status === "error" ? s.error?.code : s.status === "loading" ? "loading" : s.value));
    await vi.waitFor(() => expect(shown).toEqual(["u1"]));
    const order: string[] = [];
    auth.onIdentityChange(() => order.push(`session ${auth.getState().status}`));
    auth.subscribe(() => {
      order.push(`screen ${auth.getState().status}`);
      if (auth.getState().status === "signedOut") off();
    });
    await auth.signOut();
    await auth.signUpEmail(bob);
    expect(shown).toEqual(["u1"]);
    expect(order).toEqual(["screen signedOut", "session signedOut", "session signedIn", "screen signedIn"]);
    await client.close();
  });

  it("a client that a plain listener unbinds at a sign-out is not told of it", async () => {
    const { first: auth, bob } = await anaOnScreen();
    const client = { setAuth: vi.fn() };
    const unbind = bindEmberAuth(client, auth);
    auth.subscribe(unbind);
    await auth.signOut();
    expect(client.setAuth).not.toHaveBeenCalled();
    // The other way round at a sign-in: a session's listener takes a plain one off.
    const plain = vi.fn();
    const off = auth.subscribe(plain);
    auth.onIdentityChange(off);
    await auth.signUpEmail(bob);
    expect(plain).not.toHaveBeenCalled();
  });

  describe("bound again with `initial`", () => {
    /** What a client is told by one more binding. */
    const again = (client: Parameters<typeof bindEmberAuth>[0] & { setAuth: { mock: { calls: unknown[][] } } }, auth: EmberAuthClient) => {
      const before = client.setAuth.mock.calls.length;
      bindEmberAuth(client, auth, { initial: true })();
      const told = client.setAuth.mock.calls.slice(before);
      expect(told).toHaveLength(1);
      return told[0]![1] ? "somebody else" : told[0]![0] ? "a source" : "a sign-out";
    };

    it("nothing of the user before is shown", async () => {
      const { first: auth, show, hold, gate, bob } = await anaOnScreen();
      const { client, setAuth, shown, seen } = await show(auth, false);
      bindEmberAuth(client, auth)();
      await auth.signOut();
      await auth.signUpEmail(bob);
      hold();
      bindEmberAuth(client, auth, { initial: true })();
      expect(setAuth.mock.calls).toEqual([[auth.fetchToken, { otherPerson: true }]]);
      expect([shown.at(-1), seen()]).toEqual(["loading", []]);
      gate.open();
      await vi.waitFor(() => expect(shown.at(-1)).toBe("u2"));
      expect(shown).toEqual(["u1", "loading", "u2"]);
      await client.close();
    });

    it("the client is told what it missed, and no more", async () => {
      const { first: auth, ana, bob } = await anaOnScreen();
      const client = { setAuth: vi.fn() };
      expect(again(client, auth)).toBe("a source");
      expect(again(client, auth)).toBe("a source");
      await auth.signInEmail(ana);
      expect(again(client, auth)).toBe("a source");
      await auth.signOut();
      await auth.signInEmail(ana);
      expect(again(client, auth)).toBe("a source");
      await auth.signUpEmail(bob);
      expect(again(client, auth)).toBe("somebody else");
      expect(again(client, auth)).toBe("a source");
      // The client may have moved to Ana by its own source meanwhile.
      await auth.signInEmail(ana);
      await auth.signInEmail(bob);
      expect(again(client, auth)).toBe("somebody else");
      await auth.signOut();
      expect(again(client, auth)).toBe("a sign-out");
      // From nobody to somebody is no other person.
      await auth.signInEmail(ana);
      expect(again(client, auth)).toBe("a source");
    });

    it("a binding without it in between, which tells the client nothing, does not count", async () => {
      const { first: auth, ana, bob } = await anaOnScreen();
      const client = { setAuth: vi.fn() };
      expect(again(client, auth)).toBe("a source");
      await auth.signUpEmail(bob);
      bindEmberAuth(client, auth)();
      expect(client.setAuth).toHaveBeenCalledTimes(1);
      expect(again(client, auth)).toBe("somebody else");
      // Nor while such a one is in place, and the same person signs in again.
      await auth.signInEmail(ana);
      const off = bindEmberAuth(client, auth);
      await auth.signInEmail(ana);
      off();
      expect(client.setAuth).toHaveBeenCalledTimes(3);
      expect(client.setAuth).toHaveBeenLastCalledWith(auth.fetchToken, { otherPerson: true });
    });

    it("the first one was there before the store had answered, or while nobody was signed in and the client had the source", async () => {
      const { make, ana, bob } = await anaOnScreen();
      const loading = make(); // a restart
      const client = { setAuth: vi.fn() };
      expect([again(client, loading), loading.getState().status]).toEqual(["a source", "loading"]);
      await loading.ready();
      expect(loading.getState().status).toBe("signedIn");
      await loading.signUpEmail(bob);
      expect(again(client, loading)).toBe("somebody else");

      await loading.signOut();
      const other = { setAuth: vi.fn() };
      bindEmberAuth(other, loading)();
      await loading.signInEmail(ana);
      await loading.signInEmail(bob);
      expect(again(other, loading)).toBe("somebody else");
    });
  });

  it("createEmberClient({ auth }) follows sign-in/out by itself until close(); a second binding of the pair adds no setAuth", async () => {
    const { make } = setup();
    const auth = make();
    const client = createEmberClient({ url: "https://app.example.com", auth, WebSocket: null, connectivity: null, storage: "memory", heartbeat: false, defaultShard: "global:main" });
    const setAuth = vi.spyOn(client, "setAuth");
    // As `useEmberAuthToken` does on top of it.
    const unbind = bindEmberAuth(client, auth);
    await auth.signUpEmail({ email: "cy@x.dev", password: "pw-123456", name: "Cy" });
    expect(setAuth).toHaveBeenCalledTimes(1);
    expect(setAuth).toHaveBeenLastCalledWith(auth.fetchToken);
    unbind();
    await auth.signOut();
    expect(setAuth).toHaveBeenCalledTimes(2);
    client.close();
    await auth.signInEmail({ email: "cy@x.dev", password: "pw-123456" });
    expect(setAuth).toHaveBeenCalledTimes(2);
  });
});

describe("jwtPayload", () => {
  it("reads base64url payloads without padding, with `-`/`_`, and does not need atob", () => {
    // A payload whose base64 has `+`/`/` (so `-`/`_` in base64url) and needs padding.
    const payload = { exp: 1_900_000_000, sub: "\u00ff\u00fe~~~>>>???", pad: "x" };
    const raw = btoa(JSON.stringify(payload));
    const url = raw.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    expect(url).toMatch(/[-_]/);
    const token = `h.${url}.s`;
    const atob0 = globalThis.atob;
    const TD = globalThis.TextDecoder;
    try {
      (globalThis as { atob?: unknown }).atob = undefined;
      expect(jwtPayload(token)?.exp).toBe(1_900_000_000);
      (globalThis as { TextDecoder?: unknown }).TextDecoder = undefined;
      expect(jwtPayload(token)?.exp).toBe(1_900_000_000);
    } finally {
      globalThis.atob = atob0;
      globalThis.TextDecoder = TD;
    }
    expect(jwtPayload("not-a-jwt")).toBeNull();
    expect(jwtPayload("a.!!!.b")).toBeNull();
  });
});

describe("EmberAuthClient basePath", () => {
  it("an empty basePath is the default, as Better Auth and the server resolve it (#293); a custom one is kept", async () => {
    for (const [basePath, path] of [["", "/api/auth/sign-in/email"], [undefined, "/api/auth/sign-in/email"], ["/auth", "/auth/sign-in/email"]] as const) {
      const urls: string[] = [];
      const fetch = vi.fn(async (input: RequestInfo | URL) => {
        urls.push(new URL(String(input)).pathname);
        return new Response(JSON.stringify({ code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" }), { status: 401, headers: { "content-type": "application/json" } });
      });
      const auth = createEmberAuthClient({ url: "https://app.example.com/", ...(basePath === undefined ? {} : { basePath }), fetch, tokenStore: secureTokenStore({ secureStore: fakeSecureStore() }), validateOnLoad: false });
      await auth.ready();
      await auth.signInEmail({ email: "a@x.test", password: "pw" }).catch(() => null);
      expect(urls, String(basePath)).toContain(path);
    }
  });
});

describe("a token kept on a device whose clock is wrong (#819)", () => {
  const MIN = 60_000;
  /** `ahead`: how far the device's clock is ahead of the server's. Tokens of 5 minutes; `iat: false`: they do not say when they were made. */
  async function device(ahead: number, iat = true) {
    let server = 1_800_000_000_000;
    let asked = 0;
    const fetch = (async (input: RequestInfo | URL) => {
      const json = (data: unknown, headers = {}) => new Response(JSON.stringify(data), { headers: { "content-type": "application/json", ...headers } });
      if (String(input).endsWith("/sign-in/email")) return json({ token: "s1", user: { id: "u1", email: "a@x.dev", name: "A" } }, { "set-auth-token": "s1" });
      const at = Math.floor(server / 1000);
      return json({ token: `h.${b64url({ sub: "u1", n: ++asked, exp: at + 300, ...(iat ? { iat: at } : {}) })}.s` });
    }) as typeof globalThis.fetch;
    const auth = createEmberAuthClient({ url: "https://app.example.com/", fetch, tokenStore: secureTokenStore({ secureStore: fakeSecureStore() }), now: () => server + ahead });
    await auth.signInEmail({ email: "a@x.dev", password: "pw" });
    /** The `n` of the token given after `ms` more, and whether the server still takes it. */
    return async (ms: number) => {
      server += ms;
      const p = jwtPayload((await auth.fetchToken())!) as { n: number; exp: number };
      return [p.n, p.exp * 1000 > server];
    };
  }

  /** By minute 0, 1, 3, 5, 9 and 12, of tokens that live 5 and are renewed half a minute before. */
  const course = async (ahead: number) => {
    const after = await device(ahead);
    const seen = [];
    for (const m of [0, 1, 2, 2, 4, 3]) seen.push(await after(m * MIN));
    return { tokens: seen.map(([n]) => n), taken: seen.every(([, ok]) => ok) };
  };

  it.each([[0], [60], [-60], [-2]])("%i min ahead: kept for its life, and no longer", async (ahead) => {
    expect(await course(ahead * MIN)).toEqual({ tokens: [1, 1, 1, 2, 2, 3], taken: true });
  });

  it("2 min ahead: the clock leaves a token some of its life and is taken at its word, so each is renewed early", async () => {
    expect(await course(2 * MIN)).toEqual({ tokens: [1, 1, 2, 2, 3, 4], taken: true });
  });

  it("a token that does not say when it was made: the clock decides, as ever", async () => {
    const behind = await device(-60 * MIN, false);
    expect([await behind(0), await behind(6 * MIN)]).toEqual([[1, true], [1, false]]);
    const ahead = await device(60 * MIN, false);
    expect([await ahead(0), await ahead(MIN)]).toEqual([[1, true], [2, true]]);
  });
});
