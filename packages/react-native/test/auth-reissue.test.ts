// #328: the RN client adopts a re-issued `set-auth-token` for the session still signed in (auth-sharding.md §15 row 23,
// §20 item 14; D-c20), and nothing else.
import { describe, expect, it, vi } from "vitest";
import { bindEmberAuth, createEmberAuthClient, type EmberAuthClient } from "../src/index.ts";

const b64url = (o: unknown) => btoa(JSON.stringify(o)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const NOW = 1_800_000_000_000;

interface Call {
  path: string;
  bearer: string | undefined;
  grant: string | undefined;
}

/**
 * A Better Auth (bearer + jwt plugins) with a refresh-mode Worker in front, answering as 1.7.28 does:
 * - `set-auth-token` on every answer that sets the session cookie (the bearer plugin's after hook), so `/get-session`
 *   repeats the current token (a slide) and `/change-password` with `revokeOtherSessions` names the new session's;
 * - `/change-password` with `revokeOtherSessions` deletes every session of the user, the current one included, creates
 *   one and answers `{ token, user }` with no `set-auth-jwt` (`update-user.mjs:173-191`; the jwt plugin's after hook
 *   matches `/get-session` only);
 * - `/get-session` answers `set-auth-jwt`, and `set-auth-grant` (`g<n>`) as `/token` does; a grant names its token.
 * `rekeyNext` makes the next `/get-session` re-issue its session (a new token and its JWT; the old token stays an alias
 * of the new one, as a moved session's does, so a later request with it is answered as the new one); `hold(path, at)` parks the
 * next answer of `path`, computed when the request arrives (`"arrival"`) or when it is released (`"release"`).
 */
function server() {
  const users = new Map<string, { id: string; email: string; password: string }>();
  const sessions = new Map<string, string>(); // token -> user id
  const aliases = new Map<string, string>(); // re-keyed token -> its new token
  const grants = new Map<string, string>(); // grant -> token it was bound to
  const calls: Call[] = [];
  let n = 0;
  let jwtN = 0;
  let rekey = false;
  const holds = new Map<string, Array<() => void>>();
  const parked = new Map<string, Array<"arrival" | "release">>();
  const makeJwt = (sub: string, token: string) => `${b64url({ alg: "EdDSA" })}.${b64url({ sub, sid: token, exp: Math.floor(NOW / 1000) + 300, n: ++jwtN })}.sig`;
  const json = (status: number, data: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });
  const newSession = (userId: string) => {
    const token = `sess-${userId}-${++n}`;
    sessions.set(token, userId);
    return token;
  };
  const grantFor = (token: string) => {
    const g = `g${++n}`;
    grants.set(g, token);
    return g;
  };
  const answer = (path: string, sent: string | undefined, body: any): Response => {
    const bearer = sent && aliases.has(sent) ? aliases.get(sent) : sent;
    const userId = bearer ? sessions.get(bearer) : undefined;
    const user = userId ? { id: userId, email: [...users.values()].find((u) => u.id === userId)!.email } : null;
    switch (path) {
      case "/sign-in/email": {
        const u = users.get(body.email)!;
        const token = newSession(u.id);
        return json(200, { redirect: false, token, user: { id: u.id, email: u.email } }, { "set-auth-token": token });
      }
      case "/get-session": {
        if (!userId || !bearer) return json(200, null);
        let token = bearer;
        if (rekey) {
          rekey = false;
          sessions.delete(bearer);
          token = newSession(userId);
          aliases.set(bearer, token);
        }
        return json(200, { user, session: { userId, token } }, { "set-auth-token": token, "set-auth-jwt": makeJwt(userId, token), "set-auth-grant": grantFor(token) });
      }
      case "/token":
        if (!userId || !bearer) return json(401, { code: "UNAUTHORIZED", message: "Unauthorized" });
        return json(200, { token: makeJwt(userId, bearer) }, { "set-auth-grant": grantFor(bearer) });
      case "/change-password": {
        if (!userId) return json(401, { code: "UNAUTHORIZED", message: "Unauthorized" });
        const u = [...users.values()].find((x) => x.id === userId)!;
        if (u.password !== body.currentPassword) return json(400, { code: "INVALID_PASSWORD", message: "Invalid password" });
        u.password = body.newPassword;
        if (!body.revokeOtherSessions) return json(200, { token: null, user });
        for (const [t, id] of sessions) if (id === userId) sessions.delete(t);
        const token = newSession(userId);
        return json(200, { token, user }, { "set-auth-token": token });
      }
      case "/multi-session/set-active": {
        // Better Auth answers the chosen session and its user, and sets its cookie (so `set-auth-token`).
        const other = sessions.get(body.sessionToken)!;
        return json(200, { session: { token: body.sessionToken, userId: other }, user: { id: other } }, { "set-auth-token": body.sessionToken });
      }
      case "/fail-with-token": {
        // A failure that still carries a new token and names the user (a proxy echoing headers): never adopted.
        const token = newSession(userId!);
        return json(500, { code: "INTERNAL", message: "boom", user }, { "set-auth-token": token });
      }
      case "/update-user":
        // The caller's own write: an empty `set-auth-grant` (a reset).
        return json(200, { status: true }, { "set-auth-grant": "" });
      case "/admin/impersonate-user": {
        const token = newSession(body.userId);
        return json(200, { session: { token }, user: { id: body.userId } }, { "set-auth-token": token });
      }
      case "/sign-out":
        if (bearer) sessions.delete(bearer);
        return json(200, { success: true });
    }
    return json(404, { code: "NOT_FOUND", message: "?" });
  };
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/api/auth", "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const bearer = headers.authorization?.replace(/^Bearer /, "");
    calls.push({ path, bearer, grant: headers["x-ember-grant"] });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const at = parked.get(path)?.shift();
    if (!at) return answer(path, bearer, body);
    const early = at === "arrival" ? answer(path, bearer, body) : null;
    await new Promise<void>((release) => holds.set(path, [...(holds.get(path) ?? []), release]));
    const res = early ?? answer(path, bearer, body);
    return res;
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    sessions,
    grants,
    /** A second session of user `id`, as a multi-session device holds. */
    sessionOf: (id: string) => newSession(id),
    signUp: (email: string, password: string) => {
      const id = `u${users.size + 1}`;
      users.set(email, { id, email, password });
      return newSession(id);
    },
    rekeyNext: () => void (rekey = true),
    hold: (path: string, at: "arrival" | "release") => void parked.set(path, [...(parked.get(path) ?? []), at]),
    release: (path: string) => holds.get(path)?.shift()?.(),
  };
}

/** A token store that records its writes. */
function store(initial: string | null) {
  let value = initial;
  const writes: Array<string | null> = [];
  return {
    writes,
    value: () => value,
    store: {
      get: async () => value,
      set: async (t: string) => void writes.push((value = t)),
      clear: async () => void writes.push((value = null)),
    },
  };
}

/** `mintEveryTime`: no JWT is ever fresh enough to reuse, so every `fetchToken()` is a `/token` that shows the grant sent. */
async function setup(o: { mintEveryTime?: boolean } = {}) {
  const s = server();
  const token = s.signUp("ada@x.dev", "pw-old-123");
  s.signUp("bo@x.dev", "pw-bo-123");
  const st = store(token);
  const auth = createEmberAuthClient({
    url: "https://app.example.com",
    fetch: s.fetch,
    tokenStore: st.store,
    now: () => NOW,
    validateOnLoad: false,
    // Sent on native by default; happy-dom has a page origin of its own.
    grantHeader: "always",
    ...(o.mintEveryTime ? { jwtRefreshMarginMs: 600_000 } : {}),
  });
  await auth.ready();
  const identity = vi.fn();
  auth.onIdentityChange(identity);
  const setAuth = vi.fn();
  bindEmberAuth({ setAuth }, auth);
  const states: string[] = [];
  auth.subscribe(() => states.push(auth.getState().status));
  return { s, st, auth, token, identity, setAuth, states };
}

const jwtSid = (jwt: string | null) => (jwt ? (JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { sid: string }).sid : null);
const changePassword = (auth: EmberAuthClient) =>
  auth.request<{ token: string; user: { id: string } }>("/change-password", { body: { currentPassword: "pw-old-123", newPassword: "pw-new-456", revokeOtherSessions: true } });
/** The grants the server bound to `token`, oldest first. */
const grantsOf = (s: ReturnType<typeof server>, token: string) => [...s.grants].filter(([, t]) => t === token).map(([g]) => g);

describe("EmberAuthClient re-issue (#328)", () => {
  it("change-password with revokeOtherSessions keeps the device signed in, as the same identity", async () => {
    const { s, st, auth, token, identity, setAuth, states } = await setup();
    await auth.getSession();
    const oldJwt = await auth.fetchToken();
    expect(jwtSid(oldJwt)).toBe(token);
    const user = auth.getState().user;
    expect(user).toEqual({ id: "u1", email: "ada@x.dev" });

    const r = await changePassword(auth);
    const reissued = r.data.token;
    expect(s.calls.at(-1)).toEqual({ path: "/change-password", bearer: token, grant: undefined });
    // Better Auth's answer: the new token in the header and the body, no JWT; every old session deleted.
    expect(r.headers.get("set-auth-token")).toBe(reissued);
    expect(r.headers.get("set-auth-jwt")).toBeNull();
    expect([...s.sessions].filter(([, u]) => u === "u1").map(([t]) => t)).toEqual([reissued]);
    // The device holds the new token, in memory and in SecureStore (one write).
    expect(await auth.getSessionToken()).toBe(reissued);
    expect(st.writes).toEqual([reissued]);
    // The same session as far as the app is concerned: no state change, no identity listener, no `setAuth`.
    expect(auth.getState()).toEqual({ status: "signedIn", user });
    expect(auth.getState().user).toBe(user);
    expect(states).toEqual(["signedIn"]);
    expect(identity).not.toHaveBeenCalled();
    expect(setAuth).not.toHaveBeenCalled();

    // Its next calls run as the new session (today they ran with the deleted token and signed the device out).
    const calls = s.calls.length;
    const jwt = await auth.fetchToken();
    expect(jwtSid(jwt)).toBe(reissued);
    expect(await auth.getSession()).toEqual({ user, session: { userId: "u1", token: reissued } });
    expect(s.calls.slice(calls).map((c) => [c.path, c.bearer])).toEqual([
      ["/token", reissued],
      ["/get-session", reissued],
    ]);
    expect(auth.getState().status).toBe("signedIn");
    expect(identity).not.toHaveBeenCalled();
  });

  it("clears the cached JWT when the re-issuing answer has none: the old one names the old session", async () => {
    const { s, auth, token } = await setup();
    await auth.getSession();
    expect(jwtSid(await auth.fetchToken())).toBe(token);
    expect(s.calls.map((c) => c.path)).toEqual(["/get-session"]);
    const { data } = await changePassword(auth);
    expect(jwtSid(await auth.fetchToken())).toBe(data.token);
    expect(s.calls.map((c) => c.path)).toEqual(["/get-session", "/change-password", "/token"]);
  });

  it("keeps the re-issuing answer's own JWT, bound to the new token, and mints none", async () => {
    const { s, st, auth, token, identity, setAuth } = await setup();
    await auth.getSession();
    expect(jwtSid(await auth.fetchToken())).toBe(token);
    // A re-issue on `/get-session` (a re-keyed session): a new token and its JWT in the same answer.
    s.rekeyNext();
    const r = await auth.request("/get-session");
    const reissued = r.headers.get("set-auth-token")!;
    expect(reissued).not.toBe(token);
    expect(await auth.getSessionToken()).toBe(reissued);
    expect(st.writes).toEqual([reissued]);
    const jwt = await auth.fetchToken();
    expect(jwt).toBe(r.headers.get("set-auth-jwt"));
    expect(jwtSid(jwt)).toBe(reissued);
    expect(s.calls.map((c) => c.path)).toEqual(["/get-session", "/get-session"]);
    expect(identity).not.toHaveBeenCalled();
    expect(setAuth).not.toHaveBeenCalled();
  });

  it("drops the held grant on a re-issue (it is bound to the old token) and sends the new token's next", async () => {
    const { s, auth, token } = await setup({ mintEveryTime: true });
    await auth.getSession();
    const [g1] = grantsOf(s, token);
    await auth.fetchToken();
    const g2 = grantsOf(s, token)[1]!;
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: token, grant: g1 });

    const { data } = await changePassword(auth);
    // The first mint under the new token sends no grant: `g2` names the old token, which the Worker's check would refuse.
    await auth.fetchToken();
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: data.token, grant: undefined });
    const [n1] = grantsOf(s, data.token);
    await auth.fetchToken();
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: data.token, grant: n1 });
    expect(s.calls.filter((c) => c.grant === g2)).toEqual([]);
    // A fresh mint still sends `none` (a grant was seen from this server).
    await auth.fetchToken({ fresh: true });
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: data.token, grant: "none" });
  });

  it("does not take the re-issuing answer's grant; the next `/token` brings the new token's", async () => {
    const { s, auth, token } = await setup({ mintEveryTime: true });
    await auth.getSession();
    s.rekeyNext();
    await auth.getSession();
    const reissued = (await auth.getSessionToken())!;
    expect(reissued).not.toBe(token);
    expect(grantsOf(s, reissued)).toHaveLength(1);
    await auth.fetchToken();
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: reissued, grant: undefined });
    await auth.fetchToken();
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: reissued, grant: grantsOf(s, reissued)[1] });
  });

  it("a same-value slide is a no-op: no store write, no identity listener", async () => {
    const { s, st, auth, token, identity, setAuth, states } = await setup();
    await auth.getSession();
    const r = await auth.request("/get-session");
    expect(r.headers.get("set-auth-token")).toBe(token);
    expect(s.calls.map((c) => [c.path, c.bearer])).toEqual([
      ["/get-session", token],
      ["/get-session", token],
    ]);
    expect(await auth.getSessionToken()).toBe(token);
    expect(st.writes).toEqual([]);
    expect(identity).not.toHaveBeenCalled();
    expect(setAuth).not.toHaveBeenCalled();
    expect(states).toEqual(["signedIn"]);
    // Its JWT and grant are taken as before (#217 b4): the same session.
    expect(await auth.fetchToken()).toBe(r.headers.get("set-auth-jwt"));
    expect(s.calls).toHaveLength(2);
  });

  it("an account switch with a late re-issue for the old account adopts nothing", async () => {
    const { s, st, auth, token, identity, setAuth } = await setup();
    // A's `/get-session` re-issues A's session; its answer comes back late.
    s.rekeyNext();
    s.hold("/get-session", "arrival");
    const late = auth.request("/get-session");
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    // Meanwhile the user signs in as B.
    const b = await auth.signInEmail({ email: "bo@x.dev", password: "pw-bo-123" });
    expect(b).toEqual({ id: "u2", email: "bo@x.dev" });
    const bToken = (await auth.getSessionToken())!;
    expect(identity).toHaveBeenCalledTimes(1);
    expect(setAuth).toHaveBeenCalledTimes(1);
    const bJwt = await auth.fetchToken();
    expect(jwtSid(bJwt)).toBe(bToken);

    s.release("/get-session");
    const r = await late;
    expect(s.calls[0]!.bearer).toBe(token);
    expect(r.headers.get("set-auth-token")).not.toBe(token);
    // B stays: A's new token and its JWT are dropped.
    expect(await auth.getSessionToken()).toBe(bToken);
    expect(st.writes).toEqual([bToken]);
    expect(auth.getState()).toEqual({ status: "signedIn", user: b });
    expect(await auth.fetchToken()).toBe(bJwt);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(setAuth).toHaveBeenCalledTimes(1);
  });

  it("a sign-out with a re-issue in flight stays signed out, with no flapping and no extra identity event", async () => {
    const { s, st, auth, identity, setAuth, states } = await setup();
    s.rekeyNext();
    s.hold("/get-session", "arrival");
    const late = auth.request("/get-session");
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    await auth.signOut();
    expect(identity).toHaveBeenCalledTimes(1);
    s.release("/get-session");
    const r = await late;
    expect(r.headers.get("set-auth-token")).toMatch(/^sess-u1-/);
    expect(await auth.getSessionToken()).toBeNull();
    expect(st.writes).toEqual([null]);
    expect(auth.getState()).toEqual({ status: "signedOut", user: null });
    expect(states).toEqual(["signedOut"]);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(setAuth).toHaveBeenCalledTimes(1);
    expect(await auth.fetchToken()).toBeNull();
  });

  it("two requests across a re-issue: the first answer adopts the new token, the second (sent with the old one) changes nothing", async () => {
    const { s, st, auth, token, identity, setAuth } = await setup();
    await auth.getSession(); // a same-value slide: the device knows its user
    s.calls.length = 0;
    s.rekeyNext();
    s.hold("/get-session", "arrival");
    const first = auth.request("/get-session");
    await vi.waitFor(() => expect(s.calls).toHaveLength(1));
    s.hold("/get-session", "arrival");
    const second = auth.request("/get-session");
    await vi.waitFor(() => expect(s.calls).toHaveLength(2));
    expect(s.calls.map((c) => c.bearer)).toEqual([token, token]);

    s.release("/get-session");
    const a = await first;
    const adopted = a.headers.get("set-auth-token")!;
    expect(adopted).not.toBe(token);
    expect(await auth.getSessionToken()).toBe(adopted);
    s.release("/get-session");
    const b = await second;
    // The second answer names the same new session (the old token is its alias), with a JWT of its own.
    expect(b.headers.get("set-auth-token")).toBe(adopted);
    expect(b.headers.get("set-auth-jwt")).not.toBe(a.headers.get("set-auth-jwt"));
    // Sent with a token the device no longer holds: no second adoption, no store write, its JWT not cached.
    expect(await auth.getSessionToken()).toBe(adopted);
    expect(st.writes).toEqual([adopted]);
    expect(await auth.fetchToken()).toBe(a.headers.get("set-auth-jwt"));
    expect(auth.getState().status).toBe("signedIn");
    expect(identity).not.toHaveBeenCalled();
    expect(setAuth).not.toHaveBeenCalled();
  });

  it("requests sent before change-password and answered after it neither sign out nor undo the re-issue", async () => {
    const { s, st, auth, token, identity } = await setup({ mintEveryTime: true });
    await auth.getSession();
    s.calls.length = 0;
    // A validation and a mint in flight with the old token, answered after the change deleted its session.
    s.hold("/get-session", "release");
    s.hold("/token", "release");
    const validating = auth.getSession();
    const minting = auth.fetchToken({ fresh: true });
    await vi.waitFor(() => expect(s.calls).toHaveLength(2));
    const { data } = await changePassword(auth);
    s.release("/get-session");
    s.release("/token");
    expect(await validating).toBeNull();
    await expect(minting).rejects.toMatchObject({ status: 401 });
    expect(s.calls.slice(0, 2).map((c) => c.bearer)).toEqual([token, token]);
    expect(await auth.getSessionToken()).toBe(data.token);
    expect(st.writes).toEqual([data.token]);
    expect(auth.getState().status).toBe("signedIn");
    expect(identity).not.toHaveBeenCalled();
    expect(jwtSid(await auth.fetchToken())).toBe(data.token);
  });

  it("answers that start a session are not re-issues: impersonation via request() adopts nothing, sign-in fires the identity listener", async () => {
    const { s, st, auth, token, identity, setAuth } = await setup();
    const r = await auth.request("/admin/impersonate-user", { body: { userId: "u2" } });
    expect(r.headers.get("set-auth-token")).not.toBe(token);
    expect(await auth.getSessionToken()).toBe(token);
    expect(st.writes).toEqual([]);
    expect(identity).not.toHaveBeenCalled();

    // Signed in as A, sign in as B: an identity change through `establish()`.
    await auth.signInEmail({ email: "bo@x.dev", password: "pw-bo-123" });
    expect(auth.getState()).toEqual({ status: "signedIn", user: { id: "u2", email: "bo@x.dev" } });
    expect(identity).toHaveBeenCalledTimes(1);
    expect(setAuth).toHaveBeenCalledTimes(1);
    expect(st.writes).toEqual([await auth.getSessionToken()]);
    expect(s.calls.map((c) => c.path)).toEqual(["/admin/impersonate-user", "/sign-in/email"]);
  });

  it("a SecureStore write that fails does not fail the request: the new token serves this run", async () => {
    const s = server();
    const token = s.signUp("ada@x.dev", "pw-old-123");
    const auth = createEmberAuthClient({
      url: "https://app.example.com",
      fetch: s.fetch,
      tokenStore: { get: async () => token, set: () => Promise.reject(new Error("keychain locked")), clear: async () => undefined },
      now: () => NOW,
      validateOnLoad: false,
    });
    await auth.getSession();
    const { data } = await changePassword(auth);
    expect(await auth.getSessionToken()).toBe(data.token);
    expect(jwtSid(await auth.fetchToken())).toBe(data.token);
  });

  it("a failed answer carrying a new token adopts nothing", async () => {
    const { s, st, auth, token, identity } = await setup();
    await auth.getSession();
    const jwt = await auth.fetchToken();
    await expect(auth.request("/fail-with-token")).rejects.toMatchObject({ status: 500 });
    expect(s.calls.at(-1)!.path).toBe("/fail-with-token");
    expect(await auth.getSessionToken()).toBe(token);
    expect(st.writes).toEqual([]);
    expect(await auth.fetchToken()).toBe(jwt);
    expect(identity).not.toHaveBeenCalled();
  });

  it("a switch to another user's session (multi-session set-active) is not a re-issue, and adopts nothing", async () => {
    const { s, st, auth, token, identity, setAuth } = await setup();
    await auth.getSession();
    const jwt = await auth.fetchToken();
    const bo = s.sessionOf("u2");
    const r = await auth.request("/multi-session/set-active", { body: { sessionToken: bo } });
    expect(r.headers.get("set-auth-token")).toBe(bo);
    expect(await auth.getSessionToken()).toBe(token);
    expect(st.writes).toEqual([]);
    expect(auth.getState()).toEqual({ status: "signedIn", user: { id: "u1", email: "ada@x.dev" } });
    expect(await auth.fetchToken()).toBe(jwt);
    expect(identity).not.toHaveBeenCalled();
    expect(setAuth).not.toHaveBeenCalled();
  });

  it("the same user's other session through set-active is a re-issue", async () => {
    const { s, st, auth, identity } = await setup();
    await auth.getSession();
    const mine = s.sessionOf("u1");
    await auth.request("/multi-session/set-active", { body: { sessionToken: mine } });
    expect(await auth.getSessionToken()).toBe(mine);
    expect(st.writes).toEqual([mine]);
    expect(identity).not.toHaveBeenCalled();
  });

  it("adopts nothing while the device does not know its user yet (no validation answered, no JWT)", async () => {
    const { s, st, auth, token, identity } = await setup();
    expect(auth.getState()).toEqual({ status: "signedIn", user: null });
    await changePassword(auth);
    expect(s.calls.map((c) => c.path)).toEqual(["/change-password"]);
    expect(await auth.getSessionToken()).toBe(token);
    expect(st.writes).toEqual([]);
    expect(identity).not.toHaveBeenCalled();
  });

  it("knows its user from the cached JWT: a re-issuing validation then sets the signed-in user", async () => {
    const { s, auth, token, identity, states } = await setup();
    expect(jwtSid(await auth.fetchToken())).toBe(token); // a JWT of u1, no `/get-session` yet
    expect(auth.getState().user).toBeNull();
    s.rekeyNext();
    const session = await auth.getSession();
    const reissued = (await auth.getSessionToken())!;
    expect(reissued).not.toBe(token);
    expect(session).toEqual({ user: { id: "u1", email: "ada@x.dev" }, session: { userId: "u1", token: reissued } });
    expect(auth.getState()).toEqual({ status: "signedIn", user: { id: "u1", email: "ada@x.dev" } });
    expect(states).toEqual(["signedIn"]);
    expect(identity).not.toHaveBeenCalled();
  });

  it("does not keep a re-issuing answer's JWT minted before a reset that arrived while it was in flight", async () => {
    const { s, auth, token } = await setup();
    await auth.getSession();
    s.rekeyNext();
    s.hold("/get-session", "arrival");
    const late = auth.request("/get-session");
    await vi.waitFor(() => expect(s.calls).toHaveLength(2));
    await auth.request("/update-user", { body: { name: "Ada L." } }); // the caller's write: a reset
    s.release("/get-session");
    const r = await late;
    const reissued = r.headers.get("set-auth-token")!;
    expect(reissued).not.toBe(token);
    // Adopted, but its JWT predates the write: the next one is minted.
    expect(await auth.getSessionToken()).toBe(reissued);
    const jwt = await auth.fetchToken();
    expect(jwt).not.toBe(r.headers.get("set-auth-jwt"));
    expect(jwtSid(jwt)).toBe(reissued);
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: reissued, grant: undefined });
  });

  it("replaces a JWT that a request sent later with the old token cached first (it names the old session)", async () => {
    const { s, auth, token } = await setup();
    await auth.getSession();
    s.hold("/change-password", "release");
    const changing = changePassword(auth);
    await vi.waitFor(() => expect(s.calls).toHaveLength(2));
    // Sent after the change-password, with the old token, answered first: cached under a higher sequence number.
    const old = await auth.fetchToken({ fresh: true });
    expect(jwtSid(old)).toBe(token);
    s.release("/change-password");
    const { data } = await changing;
    expect(await auth.getSessionToken()).toBe(data.token);
    const jwt = await auth.fetchToken();
    expect(jwtSid(jwt)).toBe(data.token);
    expect(s.calls.at(-1)).toEqual({ path: "/token", bearer: data.token, grant: undefined });
  });
});
