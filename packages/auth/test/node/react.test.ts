// @vitest-environment happy-dom
/** `@freecorps/ember-auth/react`: the token that a page came with, then the session's own. */
import { act, cleanup, render } from "@testing-library/react";
import { createAuthClient } from "better-auth/react";
import { createElement, Fragment, StrictMode, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_GRANT_COOKIE } from "../../src/refresh/cookie.ts";
import { EmberAuthProvider, useBetterAuthToken, type BetterAuthReactClient, type BetterAuthToken } from "../../src/react.ts";

type Session = { data: { session: Record<string, unknown>; user: Record<string, unknown> } | null; isPending: boolean; error?: { status?: number } | null };
const session = (id: string, more: { session?: object; user?: object } = {}): Session => ({ data: { session: { id, userId: "u", ...more.session }, user: { id: "u", ...more.user } }, isPending: false });
const NONE: Session = { data: null, isPending: false };
const PENDING: Session = { data: null, isPending: true };
/** The server could not say; `status` undefined: no network. */
const failed = (status?: number): Session => ({ data: null, isPending: false, error: status === undefined ? {} : { status } });
const PAGE = (globalThis as unknown as { location: { origin: string } }).location.origin;
let made = 0;
const jwt = (sid: string, seconds = 300) => `h.${btoa(JSON.stringify({ sid, n: ++made, exp: Math.floor(Date.now() / 1000) + seconds })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")}.s`;

/** Better Auth's React client, with its answers to `/token`. */
function fake(first: Session = PENDING) {
  const refetch = vi.fn();
  let now = { ...first, refetch };
  const pending = { ...PENDING, refetch };
  const listeners = new Set<() => void>();
  const answers: ((query: unknown) => unknown)[] = [];
  const asked: unknown[] = [];
  const redirects: unknown[] = [];
  const signals = new Set<() => void>();
  const notify = vi.fn((_signal: string) => signals.forEach((l) => l()));
  const client: BetterAuthReactClient = {
    $store: { notify, atoms: { $sessionSignal: { listen: (l: () => void) => (signals.add(l), () => void signals.delete(l)) } } },
    useSession: () =>
      useSyncExternalStore(
        (l) => (listeners.add(l), () => void listeners.delete(l)),
        () => now,
        () => pending,
      ),
    async $fetch(path, options) {
      redirects.push(options?.redirect);
      asked.push(options?.query ? [path, options.query] : path);
      return (await (answers.shift() ?? (() => ({ data: { token: jwt("s1") } })))(options?.query)) as { data?: unknown };
    },
  };
  return { client, asked, redirects, answers, signals, notify, refetch, signal: () => act(() => notify("$sessionSignal")), set: (s: Session) => act(() => ((now = { ...s, refetch }), listeners.forEach((l) => l()))) };
}

let seen: BetterAuthToken[] = [];
const last = () => seen.at(-1)!;
function Probe({ auth, token }: { auth: BetterAuthReactClient; token?: string | null | undefined }): ReactNode {
  const state = useBetterAuthToken(auth, token);
  seen.push(state);
  return `${state.isLoading ? "loading" : state.isAuthenticated ? "in" : "out"}`;
}
afterEach(() => {
  cleanup();
  seen = [];
  vi.useRealTimers();
});

describe("useBetterAuthToken", () => {
  it("starts signed in from the page's token, as the server rendered it, and asks for none while it lasts", async () => {
    const auth = fake();
    const token = jwt("s1");
    expect(renderToString(createElement(Probe, { auth: auth.client, token }))).toBe("in");
    render(createElement(Probe, { auth: auth.client, token }));
    expect(seen.every((s) => s.isAuthenticated && !s.isLoading)).toBe(true);
    const source = last().fetchToken;
    expect(await source()).toBe(token);
    expect(last().sessionId).toBe("s1");
    // The session itself, loaded: the same source, so the client does not start again.
    auth.set(session("s1", { session: { expiresAt: 1 } }));
    auth.set(session("s1", { session: { expiresAt: 2, updatedAt: 3 } }));
    expect(last().fetchToken).toBe(source);
    expect(await source()).toBe(token);
    expect(auth.asked).toEqual([]);
  });

  it("`/token` follows no redirect, a fresh one neither: another address gets no question and gives no token (#731)", async () => {
    const auth = fake();
    render(createElement(Probe, { auth: auth.client }));
    auth.set(session("s1"));
    await last().fetchToken();
    await last().fetchToken({ fresh: true });
    expect(auth.asked).toHaveLength(2);
    expect(auth.redirects).toEqual(["manual", "manual"]);
  });

  it("the page's token is over with the first answer about the session: a sign-out is not undone by the next question", async () => {
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token: jwt("s1") }));
    auth.set(session("s1"));
    auth.set(NONE);
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: false });
    // (Better Auth asks again when the window has the focus: no data, and pending.)
    auth.set(PENDING);
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
    auth.set(NONE);
    expect(seen.slice(-3).some((s) => s.isAuthenticated)).toBe(false);
  });

  it("a page's token whose session has ended is not used after the first answer either", () => {
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token: jwt("s1") }));
    auth.set(NONE);
    auth.set(PENDING);
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
  });

  it("without one it waits for the session, then asks once for all who want it", async () => {
    const auth = fake();
    render(createElement(Probe, { auth: auth.client }));
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
    auth.set(session("s1"));
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: true });
    const [a, b] = await Promise.all([last().fetchToken(), last().fetchToken()]);
    expect([a === b, await last().fetchToken(), auth.asked]).toEqual([true, a, ["/token"]]);
  });

  it("asks again when the token is about to end, and when the server refused it", async () => {
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token: jwt("s1", 20) }));
    const second = await last().fetchToken();
    expect(auth.asked).toEqual(["/token"]);
    const third = await last().fetchToken({ fresh: true });
    expect(auth.asked).toEqual(["/token", ["/token", { disableCookieCache: true }]]);
    expect([second === third, await last().fetchToken()]).toEqual([false, third]);
  });

  describe("on a device whose clock is wrong (#819)", () => {
    const MIN = 60_000;
    /** `ahead`: how far this clock is ahead of the server's. Its tokens last 5 minutes; the page's is `age` old. */
    function device(ahead: number, { page, iat = true }: { page?: number; iat?: boolean } = {}) {
      vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
      const mint = (age = 0) => {
        const at = Math.floor((Date.now() - ahead - age) / 1000);
        return `h.${btoa(JSON.stringify({ sid: "s1", n: ++made, exp: at + 300, ...(iat ? { iat: at } : {}) })).replace(/=/g, "")}.s`;
      };
      const auth = fake(page === undefined ? session("s1") : PENDING);
      for (let i = 0; i < 9; i++) auth.answers.push(() => ({ data: { token: mint() } }));
      render(createElement(Probe, { auth: auth.client, ...(page !== undefined && { token: mint(page) }) }));
      /** How often `/token` was asked by `ms` from now, and whether the server takes what is given then. */
      return async (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
        const token = await last().fetchToken();
        return [auth.asked.length, (JSON.parse(atob(token!.split(".")[1]!)) as { exp: number }).exp * 1000 > Date.now() - ahead];
      };
    }

    it.each([[0], [60], [-60]])("%i min ahead: a token is kept for its life, and no longer", async (min) => {
      const after = device(min * MIN);
      expect([await after(0), await after(MIN), await after(3 * MIN), await after(MIN), await after(4 * MIN), await after(MIN)]).toEqual([[1, true], [1, true], [1, true], [2, true], [2, true], [3, true]]);
    });

    it.each([[60], [-60]])("%i min ahead: nobody knows how old the page's token is, so another is asked for", async (min) => {
      const after = device(min * MIN, { page: 4 * MIN });
      expect([await after(0), await after(4 * MIN), await after(MIN)]).toEqual([[1, true], [1, true], [2, true]]);
    });

    it("with the clock right, the page's token is used until its own end", async () => {
      const after = device(0, { page: 2 * MIN });
      expect([await after(0), await after(2 * MIN), await after(MIN)]).toEqual([[0, true], [0, true], [1, true]]);
    });

    it("a token that does not say when it was made: the clock decides, as ever", async () => {
      const behind = device(-60 * MIN, { iat: false });
      expect([await behind(0), await behind(6 * MIN)]).toEqual([[1, true], [1, false]]);
      cleanup();
      const ahead = device(60 * MIN, { iat: false });
      expect([await ahead(0), await ahead(MIN)]).toEqual([[1, true], [2, true]]);
    });
  });

  it("a plain answer that comes after a fresh one does not replace it", async () => {
    const auth = fake(session("s1"));
    render(createElement(Probe, { auth: auth.client }));
    const [old, fresh] = [jwt("s1"), jwt("s1")];
    let answer!: (x: unknown) => void;
    auth.answers.push(() => new Promise((r) => (answer = r)), () => ({ data: { token: fresh } }));
    const plain = last().fetchToken();
    expect(await last().fetchToken({ fresh: true })).toBe(fresh);
    answer({ data: { token: old } });
    await plain;
    expect(await last().fetchToken()).toBe(fresh);
  });

  it.each([[500], [503], [429], [undefined]])("a first answer that says nothing of the session (%s) is none: the page's token stays, and an answer ends it", async (status) => {
    const auth = fake();
    const token = jwt("s1");
    render(createElement(Probe, { auth: auth.client, token }));
    const source = last().fetchToken;
    for (const s of [failed(status), PENDING, failed(status)]) {
      auth.set(s);
      expect(last()).toMatchObject({ isLoading: false, isAuthenticated: true, fetchToken: source });
    }
    expect(await source()).toBe(token);
    auth.set(session("s1"));
    expect(last().fetchToken).toBe(source);
    auth.set(NONE);
    expect(last().isAuthenticated).toBe(false);
  });

  it("a 401 is an answer: nobody", () => {
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token: jwt("s1") }));
    auth.set(failed(401));
    auth.set(PENDING);
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
  });

  it("a sign-out before the first answer ends the page's token, also when no answer comes after it", () => {
    const auth = fake();
    const { unmount } = render(createElement(Probe, { auth: auth.client, token: jwt("s1") }));
    auth.signal();
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
    // (A failure says nothing: not known, which is not signed out.)
    auth.set(failed(503));
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
    auth.set(PENDING);
    expect(last().isAuthenticated).toBe(false);
    // (One stays, however many come and go: what counts the signals for the sources they gave.)
    const listeners = auth.signals.size;
    unmount();
    render(createElement(Probe, { auth: auth.client })).unmount();
    expect([listeners, auth.signals.size]).toEqual([2, 1]);
  });

  it.each([undefined, 503, 404])("a first question that fails (%s) signs nobody out: it is asked again, later each time", (status) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = fake();
    // (Two components: one question.)
    render(createElement(StrictMode, null, createElement(Probe, { auth: auth.client }), createElement(Probe, { auth: auth.client })));
    const waited = [250, 500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000].map((ms, i) => {
      auth.set(failed(status));
      vi.advanceTimersByTime(ms - 1);
      expect(auth.refetch).toHaveBeenCalledTimes(i);
      vi.advanceTimersByTime(1);
      auth.set(PENDING);
      return auth.refetch.mock.calls.length;
    });
    expect(waited).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(seen.every((s) => s.isLoading && !s.isAuthenticated)).toBe(true);
    auth.set(NONE);
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: false });
  });

  it("the same error again, and one that nothing was rendered for in between: still asked again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = fake();
    // (Another component that waited for it leaves.)
    const other = render(createElement(Probe, { auth: auth.client }));
    const { unmount } = render(createElement(Probe, { auth: auth.client }));
    const error = failed(503);
    auth.set(error);
    other.unmount();
    auth.set(PENDING);
    auth.set(error);
    render(createElement(Probe, { auth: auth.client })).unmount();
    for (let i = 1; i <= 3; i++) {
      auth.set(error);
      vi.advanceTimersByTime(250 * 2 ** (i - 1));
      expect(auth.refetch).toHaveBeenCalledTimes(i);
      auth.set(PENDING);
    }
    auth.set(error);
    for (let i = 4; i <= 6; i++) {
      await vi.advanceTimersByTimeAsync(250 * 2 ** (i - 1));
      expect(auth.refetch).toHaveBeenCalledTimes(i);
    }
    unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(auth.refetch).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])("signed out, then a sign-in whose question for the session fails: not known, and asked again (rendered before that question: %s)", (again) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = fake(NONE);
    const { rerender } = render(createElement(Probe, { auth: auth.client }));
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: false });
    auth.signal();
    if (again) rerender(createElement(Probe, { auth: auth.client }));
    auth.set(PENDING);
    auth.set(failed(503));
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
    vi.advanceTimersByTime(250);
    expect(auth.refetch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("also on a page rendered for nobody, once there was a signal (Better Auth had answered before it: %s)", (answered) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token: null }));
    if (answered) auth.set(NONE);
    auth.signal();
    auth.set(PENDING);
    auth.set(failed(503));
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
    vi.advanceTimersByTime(250);
    expect(auth.refetch).toHaveBeenCalledTimes(1);
    auth.set(session("s1"));
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: true });
  });

  it.each([["somebody", session("s1")], ["nobody", NONE]])("once it is known (%s), the waits begin anew", (_, answer) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = fake();
    render(createElement(Fragment, null, createElement(Probe, { auth: auth.client }), createElement(Probe, { auth: auth.client })));
    for (let i = 0; i < 8; i++) {
      auth.set(failed(503));
      vi.advanceTimersByTime(30_000);
      auth.set(PENDING);
    }
    expect(auth.refetch).toHaveBeenCalledTimes(8);
    auth.set(answer);
    auth.set(NONE);
    auth.signal();
    auth.set(PENDING);
    for (const [i, ms] of [250, 500].entries()) {
      auth.set(failed(503));
      vi.advanceTimersByTime(ms - 1);
      expect(auth.refetch).toHaveBeenCalledTimes(8 + i);
      vi.advanceTimersByTime(1);
      expect(auth.refetch).toHaveBeenCalledTimes(9 + i);
      auth.set(PENDING);
    }
  });

  it.each([["Better Auth", undefined], ["the server that rendered the page", null]])("a later question that fails changes nothing: signed out, as %s had said", (_, token) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token }));
    if (token === undefined) {
      auth.set(NONE);
      auth.set(PENDING);
    }
    auth.set(failed(503));
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: false });
    vi.advanceTimersByTime(60_000);
    expect(auth.refetch).not.toHaveBeenCalled();
  });

  it("a page's token of another session is dropped when the session is here", async () => {
    const auth = fake();
    const token = jwt("s1");
    render(createElement(Probe, { auth: auth.client, token }));
    const source = last().fetchToken;
    auth.set(session("s2"));
    expect(last().fetchToken).not.toBe(source);
    const mine = jwt("s2");
    auth.answers.push(() => ({ data: { token: mine } }));
    expect(await last().fetchToken()).toBe(mine);
  });

  it("nor is it used when the session was known before the page's token came", async () => {
    const auth = fake(session("s2"));
    render(createElement(Probe, { auth: auth.client, token: jwt("s1") }));
    const mine = jwt("s2");
    auth.answers.push(() => ({ data: { token: mine } }));
    expect(await last().fetchToken()).toBe(mine);
  });

  it("an answer for another session is not taken: Better Auth is asked whose the cookie is now", async () => {
    const auth = fake(session("s1"));
    render(createElement(Probe, { auth: auth.client }));
    auth.answers.push(() => ({ data: { token: jwt("s2") } }), () => ({ data: { token: "h.e30.s" } }));
    await act(() => expect(last().fetchToken()).rejects.toThrow("another session"));
    expect(auth.notify.mock.calls).toEqual([["$sessionSignal"]]);
    // (And it was not kept. A token that does not say its session is taken as it is.)
    expect(await last().fetchToken()).toBe("h.e30.s");
  });

  it("a page's token that does not say its session takes the next one, whatever session that names", async () => {
    const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 })).replace(/=/g, "");
    const auth = fake();
    render(createElement(Probe, { auth: auth.client, token: `h.${payload}.s` }));
    expect([last().isAuthenticated, last().sessionId]).toEqual([true, undefined]);
    const next = jwt("s1");
    auth.answers.push(() => ({ data: { token: next } }));
    expect(await last().fetchToken({ fresh: true })).toBe(next);
    expect(auth.notify).not.toHaveBeenCalled();
  });

  it("a session does not wait for the token that another one asked for", async () => {
    const auth = fake(session("s1"));
    render(createElement(Probe, { auth: auth.client }));
    let first!: (answer: unknown) => void;
    auth.answers.push(() => new Promise((r) => (first = r)));
    const theirs = last().fetchToken();
    auth.set(session("s2"));
    const mine = jwt("s2");
    auth.answers.push(() => ({ data: { token: mine } }));
    expect(await last().fetchToken()).toBe(mine);
    first({ data: { token: jwt("s1") } });
    await theirs;
    expect(await last().fetchToken()).toBe(mine);
  });

  it("another organization is another token; the session's times are not", async () => {
    const auth = fake(session("s1", { session: { activeOrganizationId: "a" } }));
    render(createElement(Probe, { auth: auth.client }));
    const source = last().fetchToken;
    const token = await source();
    auth.set(session("s1", { session: { activeOrganizationId: "b" } }));
    expect(last().fetchToken).not.toBe(source);
    expect(last().sessionId).toBe("s1");
    expect(await last().fetchToken()).not.toBe(token);
  });

  it("`sessionId` changes with `fetchToken`, never before it, and there is none once signed out", () => {
    const auth = fake(session("s1"));
    render(createElement(Probe, { auth: auth.client }));
    const first = last();
    auth.set(session("s2"));
    // (Every pass counts, also one that React drops: a memo made in it stays.)
    expect(seen.filter((s) => s.fetchToken === first.fetchToken).map((s) => s.sessionId)).not.toContain("s2");
    expect(last().sessionId).toBe("s2");
    auth.set(NONE);
    expect(last().sessionId).toBeUndefined();
  });

  it("signed out: nobody, and a component mounted later does not start from the page's token again", () => {
    const auth = fake();
    const token = jwt("s1");
    const { unmount } = render(createElement(Probe, { auth: auth.client, token }));
    auth.set(NONE);
    expect(last()).toMatchObject({ isLoading: false, isAuthenticated: false });
    unmount();
    auth.set(PENDING);
    render(createElement(Probe, { auth: auth.client, token }));
    expect(last()).toMatchObject({ isLoading: true, isAuthenticated: false });
  });

  it("a session that ended gives null; a server that could not say, an error without the answer's text", async () => {
    const auth = fake(session("s1"));
    render(createElement(Probe, { auth: auth.client }));
    auth.answers.push(() => ({ data: null, error: { status: 401 } }), () => ({ data: null, error: { status: 503, message: "s3cret" } }), () => ({ data: {} }));
    expect(await last().fetchToken()).toBeNull();
    await expect(last().fetchToken()).rejects.toThrow(/^auth: \/token answered 503$/);
    await expect(last().fetchToken()).rejects.toThrow(/^auth: \/token gave no token$/);
  });
});

describe("EmberAuthProvider", () => {
  let log: string[] = [];
  // (Each test's own: a client may still be told something after its provider has left.)
  const target = (to = log) => ({ setAuth: vi.fn((_: unknown) => void to.push("setAuth")), clearAuth: vi.fn(() => void to.push("clearAuth")) });
  function Child() {
    useEffect(() => void log.push("child"), []);
    return null;
  }
  afterEach(() => void (log = []));

  it.each([false, true])("the client has the token before the children subscribe, and gets a source once for a session (StrictMode: %s)", (strict) => {
    const auth = fake();
    const client = target();
    const tree = createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: jwt("s1") }, createElement(Child));
    render(strict ? createElement(StrictMode, null, tree) : tree);
    expect(log.slice(0, 2)).toEqual(["setAuth", "child"]);
    auth.set(session("s1"));
    expect(client.setAuth).toHaveBeenCalledTimes(1);
    auth.set(session("s2"));
    expect(client.setAuth).toHaveBeenCalledTimes(2);
    auth.set(NONE);
    expect(client.clearAuth).toHaveBeenCalledTimes(1);
    auth.set(session("s2"));
    expect(client.setAuth).toHaveBeenCalledTimes(3);
  });

  it("says that it is the same person when the session says something new, and only then (#1056)", () => {
    const auth = fake();
    const client = target();
    const how = () => (client.setAuth.mock.calls as unknown[][]).map((c) => c[1]);
    // (The page's token names the session, and is used until something of it changes.)
    render(createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: jwt("s1") }));
    auth.set(session("s1", { session: { activeOrganizationId: "a" } }));
    auth.set(session("s1", { session: { activeOrganizationId: "b" } }));
    auth.set(session("s1", { session: { activeOrganizationId: "b" }, user: { name: "B" } }));
    expect(how()).toEqual([undefined, { samePerson: true }, { samePerson: true }]);
    auth.set(session("s2", { session: { activeOrganizationId: "b" } }));
    auth.set(NONE);
    auth.set(session("s2", { session: { activeOrganizationId: "b" } }));
    expect(how().slice(3)).toEqual([undefined, undefined]);
    expect(client.clearAuth).toHaveBeenCalledTimes(1);
  });

  it("another user, with no sign-out in between (a sign-in in another tab): the client is told so, and nobody is signed out (#1122)", () => {
    const auth = fake();
    const client = target();
    render(createElement(EmberAuthProvider, { client, authClient: auth.client }));
    const as = (sid: string, user: string, more = {}) => auth.set(session(sid, { session: { userId: user, ...more }, user: { id: user } }));
    const how = () => (client.setAuth.mock.calls.splice(0) as unknown[][]).map((c) => c[1]);
    as("s1", "ana");
    as("s2", "bob");
    expect(how()).toEqual([undefined, { otherPerson: true }]);
    // The same user: another session, or something new in this one. What is on the screen is theirs.
    as("s3", "bob");
    as("s3", "bob", { activeOrganizationId: "b" });
    expect(how()).toEqual([undefined, { samePerson: true }]);
    expect(client.clearAuth).not.toHaveBeenCalled();
    // From nobody: there is no one before.
    auth.set(NONE);
    as("s4", "ana");
    expect([client.clearAuth.mock.calls.length, how()]).toEqual([1, [undefined]]);
  });

  it("nor does the user of the page's token stay, when the session that comes is another user's (#1122)", () => {
    const token = (sid: string, sub?: string) => `h.${btoa(JSON.stringify({ sid, sub, exp: Math.floor(Date.now() / 1000) + 300 })).replace(/=/g, "")}.s`;
    const first = (sid: string, sub?: string) => {
      const [auth, client] = [fake(), target()];
      render(createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: token("s1", sub) }));
      client.setAuth.mockClear();
      auth.set(session(sid, { session: { userId: "bob" }, user: { id: "bob" } }));
      cleanup();
      expect(client.clearAuth).not.toHaveBeenCalled();
      return (client.setAuth.mock.calls as unknown[][]).map((c) => c[1]);
    };
    expect([first("s2", "ana"), first("s2", "bob")]).toEqual([[{ otherPerson: true }], [undefined]]);
    // Not known whose the token was: nothing says that it is another user.
    expect(first("s2")).toEqual([undefined]);
    // The session of that very token, under another name in it (`jwt.getSubject`): nothing new.
    expect(first("s1", "bob@acme.test")).toEqual([]);
  });

  it("a session that does not say which it is gives another person's each time", () => {
    const auth = fake({ data: { session: { userId: "u" }, user: { id: "u" } }, isPending: false });
    const client = target();
    render(createElement(EmberAuthProvider, { client, authClient: auth.client }));
    auth.set({ data: { session: { userId: "u" }, user: { id: "u", name: "B" } }, isPending: false });
    expect((client.setAuth.mock.calls as unknown[][]).map((c) => c[1])).toEqual([undefined, undefined]);
  });

  it("a sign-out while the page's token is in use ends it at once, and what is called until the answer waits", async () => {
    const auth = fake();
    const client = target();
    render(createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: jwt("s1") }));
    auth.signal();
    expect(log).toEqual(["setAuth", "clearAuth", "setAuth"]);
    const asked = (client.setAuth.mock.calls[1]![0] as BetterAuthToken["fetchToken"])();
    auth.set(failed(503));
    auth.set(PENDING);
    expect(await Promise.race([asked, Promise.resolve("waits")])).toBe("waits");
    auth.set(NONE);
    expect(await asked).toBeNull();
    expect(log).toHaveLength(3);
    auth.set(session("s2"));
    expect(client.setAuth).toHaveBeenCalledTimes(3);
  });

  it("a provider that comes in the place of another one, before the answer, leaves the client its source", () => {
    const auth = fake();
    const client = target();
    const tree = (key: string) => createElement(EmberAuthProvider, { key, client, authClient: auth.client, initialToken: jwt("s1") });
    const { rerender } = render(tree("a"));
    rerender(tree("b"));
    auth.set(failed(503));
    expect(log).toEqual(["setAuth"]);
    auth.set(NONE);
    expect(log).toEqual(["setAuth", "clearAuth"]);
  });

  describe("two providers for one client", () => {
    const two = (client: ReturnType<typeof target>, auth: BetterAuthReactClient, of: string[], initialToken?: string) => createElement(Fragment, null, ...of.map((key) => createElement(EmberAuthProvider, { key, client, authClient: auth, initialToken })));
    const source = (client: ReturnType<typeof target>) => client.setAuth.mock.calls.at(-1)![0] as BetterAuthToken["fetchToken"];

    it.each([
      ["both stay", ["a", "b"], ["a", "b"]],
      ["the first one leaves", ["a", "b"], ["b"]],
      ["the second one leaves", ["a", "b"], ["a"]],
      ["one takes the place of the other", ["a"], ["b"]],
    ])("while it is not known who is signed in, %s: one source, which waits for the answer", async (_, before, after) => {
      const auth = fake();
      const client = target();
      const { rerender } = render(two(client, auth.client, before));
      const asked = source(client)();
      rerender(two(client, auth.client, after));
      await act(() => new Promise((done) => setTimeout(done, 5)));
      expect(auth.asked).toEqual([]);
      auth.set(session("s1"));
      expect(await asked).toMatch(/^h\./);
      expect(log).toEqual(["setAuth"]);
    });

    it("a source for each session, given once, and by the one that is left", () => {
      const auth = fake(session("s1"));
      const client = target();
      const { rerender } = render(two(client, auth.client, ["a", "b"]));
      expect(log).toEqual(["setAuth"]);
      auth.set(session("s1", { session: { activeOrganizationId: "o2" } }));
      auth.set(session("s2"));
      expect(log).toEqual(["setAuth", "setAuth", "setAuth"]);
      rerender(two(client, auth.client, ["b"]));
      expect(log).toHaveLength(3);
      auth.set(session("s2", { session: { activeOrganizationId: "o2" } }));
      expect(log).toHaveLength(4);
      auth.set(NONE);
      expect(log.slice(4)).toEqual(["clearAuth"]);
    });

    it.each([["both", ["a", "b"]], ["the second", ["b"]]])("a sign-out while the page's token is in use ends it once (%s on the page)", (_, left) => {
      const auth = fake();
      const client = target();
      const token = jwt("s1");
      const { rerender } = render(two(client, auth.client, ["a", "b"], token));
      rerender(two(client, auth.client, left, token));
      auth.signal();
      expect(log).toEqual(["setAuth", "clearAuth", "setAuth"]);
    });
  });

  it.each([true, false])("taken out after a sign-out, with a question for the page's session still on its way (%s): nobody gets its token", async (fresh) => {
    const auth = fake();
    const client = target();
    const old = jwt("s1");
    const { unmount } = render(createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: old }));
    const give = (i: number) => client.setAuth.mock.calls[i]![0] as BetterAuthToken["fetchToken"];
    let answer!: () => void;
    if (fresh) {
      auth.answers.push(() => new Promise((done) => (answer = () => done({ data: { token: old } }))));
      void give(0)({ fresh: true });
    }
    auth.answers.push(() => ({ data: null, error: { status: 401 } }), () => ({ data: null, error: { status: 401 } }));
    auth.signal();
    const asked = give(1)();
    unmount();
    await Promise.resolve();
    answer?.();
    expect(await asked).toBeNull();
    // (Nor from what that answer left behind.)
    expect(await give(1)()).toBeNull();
    expect(await give(0)().catch(() => null)).not.toBe(old);
  });

  it("a sign-out after the last provider has left: the source it gave asks again, and gives no token from before", async () => {
    const auth = fake(session("s1"));
    const client = target();
    const { unmount } = render(createElement(EmberAuthProvider, { client, authClient: auth.client }));
    const source = client.setAuth.mock.calls[0]![0] as BetterAuthToken["fetchToken"];
    const token = await source();
    unmount();
    await Promise.resolve();
    // (Its token goes on until then.)
    expect([await source(), auth.asked.length]).toEqual([token, 1]);
    auth.answers.push(() => ({ data: null, error: { status: 401 } }));
    auth.signal();
    expect([await source(), auth.asked.length]).toEqual([null, 2]);
  });

  describe("after the last provider has left (#931)", () => {
    const nobody = () => ({ data: null, error: { status: 401 } });
    const down = () => ({ data: null, error: { status: 503 } });
    const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
    /** Signed in, with a client that counts as `EmberClient` does (`authEpoch`) and has asked for its token. */
    async function page({ initialToken }: { initialToken?: string } = {}) {
      vi.useFakeTimers();
      const auth = fake(session("s1"));
      let epoch = 0;
      const said: unknown[] = [];
      let source: BetterAuthToken["fetchToken"] | undefined;
      const client = {
        get authEpoch() {
          return epoch;
        },
        setAuth: (next: BetterAuthToken["fetchToken"], how?: { samePerson?: boolean; otherPerson?: boolean }) => {
          if (!how?.samePerson) epoch++;
          source = next;
          said.push(how ? Object.keys(how)[0] : "source");
        },
        clearAuth: () => {
          epoch++;
          source = undefined;
          said.push("nobody");
        },
      };
      const tree = (on: boolean) => createElement(Fragment, null, on && createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken }));
      const { rerender } = render(tree(true));
      await source!();
      said.length = 0;
      auth.asked.length = 0;
      const show = async (on: boolean) => {
        rerender(tree(on));
        await settle();
      };
      return { auth, client, said, show, leave: () => show(false), back: () => show(true), signal: async () => (auth.signal(), await settle()), token: () => source!() };
    }

    it("a sign-out: the client is told at once, and only once", async () => {
      const { auth, said, leave, signal } = await page();
      await leave();
      expect([said, auth.asked.length]).toEqual([[], 0]);
      auth.answers.push(nobody);
      await signal();
      expect([said, auth.asked.length]).toEqual([["nobody"], 1]);
      // Over: who signs in next is for a provider to say.
      await signal();
      expect([said, auth.asked.length, auth.signals.size]).toEqual([["nobody"], 1, 1]);
    });

    it.each([
      ["with Better Auth's answer still on its way", false],
      ["with the question for its token on the way too", true],
    ])("a sign-out just before it leaves, %s", async (_, asks) => {
      const { auth, said, leave, signal, token } = await page();
      auth.answers.push(nobody);
      await signal();
      expect(said).toEqual([]);
      if (asks) void token();
      await leave();
      expect([said, auth.asked.length]).toEqual([["nobody"], 1]);
    });

    it("a change of the profile, before and after it leaves: the same person's new token, and nobody is signed out", async () => {
      const { auth, said, leave, signal, token } = await page();
      await signal();
      await leave();
      expect(said).toEqual(["samePerson"]);
      const before = await token();
      await signal();
      expect(said).toEqual(["samePerson", "samePerson"]);
      expect(await token()).not.toBe(before);
      expect(auth.asked).toHaveLength(2);
    });

    it("nor where the token's `sub` is not the user's id (`jwt.getSubject`)", async () => {
      const { auth, said, leave, signal } = await page();
      await leave();
      auth.answers.push(() => ({ data: { token: `h.${btoa(JSON.stringify({ sid: "s1", sub: "u@acme.test", exp: Date.now() / 1000 + 300 }))}.s` } }));
      await signal();
      expect(said).toEqual(["samePerson"]);
    });

    it("somebody else's session: said to be another person's, and its token is given", async () => {
      const { auth, said, leave, signal, token } = await page();
      await leave();
      const other = jwt("s2");
      auth.answers.push(() => ({ data: { token: other } }));
      await signal();
      expect([said, await token(), auth.asked.length, auth.notify.mock.calls.length]).toEqual([["otherPerson"], other, 1, 1]);
    });

    it("no signal: nothing is asked when it leaves; nor where the client has a token from after the last one", async () => {
      const { auth, said, leave, back, signal, token } = await page();
      await leave();
      await back();
      await signal();
      await token();
      auth.asked.length = said.length = 0;
      await leave();
      expect(auth.asked).toEqual([]);
      expect(said).toEqual(["samePerson"]);
    });

    it("the server cannot say: the client stays as it is, and it is asked again, later each time", async () => {
      const { auth, said, leave, signal } = await page();
      await leave();
      auth.answers.push(down, down, down, nobody);
      await signal();
      const at: number[] = [];
      for (let ms = 0; ms < 2_000; ms += 50) {
        const before = auth.asked.length;
        await act(() => vi.advanceTimersByTimeAsync(50));
        if (auth.asked.length > before) at.push(ms + 50);
        if (ms + 50 < 1_750) expect(said).toEqual([]);
      }
      expect([at, said]).toEqual([[250, 750, 1_750], ["nobody"]]);
    });

    it("the answer to an earlier signal does not count", async () => {
      const { auth, said, leave, signal } = await page();
      await leave();
      let answer!: () => void;
      auth.answers.push(() => new Promise((done) => (answer = () => done(nobody()))));
      await signal();
      await signal();
      expect(said).toEqual(["samePerson"]);
      answer();
      await settle();
      expect(said).toEqual(["samePerson"]);
    });

    it("a provider that comes back takes over: an answer on its way says nothing, and a signal is its own again", async () => {
      const { auth, said, leave, back, signal } = await page();
      await leave();
      let answer!: () => void;
      auth.answers.push(() => new Promise((done) => (answer = () => done(nobody()))));
      await signal();
      await back();
      expect(said).toEqual(["samePerson"]);
      answer();
      await settle();
      auth.asked.length = 0;
      await signal();
      expect([said, auth.asked]).toEqual([["samePerson"], []]);
      auth.set(NONE);
      expect(said).toEqual(["samePerson", "nobody"]);
    });

    it("a provider that comes back while the server cannot say: the question is not asked again", async () => {
      const { auth, leave, back, signal } = await page();
      await leave();
      auth.answers.push(down);
      await signal();
      await back();
      auth.asked.length = 0;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(auth.asked).toEqual([]);
    });

    it.each([
      ["a source of the app's own", (c: { setAuth(s: () => Promise<string>): void }) => c.setAuth(async () => "own"), "source"],
      ["the app's own sign-out", (c: { clearAuth(): void }) => c.clearAuth(), "nobody"],
    ])("%s meanwhile: it stays, whatever Better Auth signals", async (_, own, told) => {
      for (const when of ["before the signal", "while it is asked"]) {
        const { auth, client, said, leave, signal } = await page();
        await leave();
        if (when === "before the signal") own(client);
        else auth.answers.push(() => (own(client), nobody()));
        await signal();
        await signal();
        expect([said, auth.asked.length]).toEqual([[told], when === "before the signal" ? 0 : 1]);
      }
    });
  });

  it("a second client, for which the page's token is not used any more: what it is asked for waits", async () => {
    const auth = fake();
    const token = jwt("s1");
    render(createElement(EmberAuthProvider, { client: target(), authClient: auth.client, initialToken: token }));
    const client = target();
    render(createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: token }));
    expect(client.setAuth).toHaveBeenCalledTimes(1);
    const asked = (client.setAuth.mock.calls[0]![0] as BetterAuthToken["fetchToken"])();
    auth.set(session("s1"));
    expect(await asked).toMatch(/^h\./);
    expect([client.setAuth.mock.calls.length, client.clearAuth.mock.calls.length]).toEqual([1, 0]);
  });

  it("a server that could not say leaves the client as it is", () => {
    const auth = fake();
    const client = target();
    render(createElement(EmberAuthProvider, { client, authClient: auth.client, initialToken: jwt("s1") }));
    auth.set(failed(503));
    auth.set(PENDING);
    auth.set(session("s1"));
    expect([client.setAuth.mock.calls.length, client.clearAuth.mock.calls.length]).toEqual([1, 0]);
  });

  it("leaves the client alone when the server said that nobody is signed in: what the page holds stays", () => {
    const auth = fake();
    render(createElement(EmberAuthProvider, { client: target(), authClient: auth.client, initialToken: null }, createElement(Child)));
    auth.set(NONE);
    expect(log).toEqual(["child"]);
  });

  describe("while it is not known who is signed in", () => {
    function pending(strict = false) {
      const auth = fake();
      const client = target();
      const tree = createElement(EmberAuthProvider, { client, authClient: auth.client }, createElement(Child));
      const { unmount } = render(strict ? createElement(StrictMode, null, tree) : tree);
      return { auth, client, unmount, source: client.setAuth.mock.calls[0]![0] as BetterAuthToken["fetchToken"] };
    }

    it.each([false, true])("the client has a source that waits, before the children call anything, and it goes on as the session's (StrictMode: %s)", async (strict) => {
      const { auth, client, source } = pending(strict);
      expect(log.slice(0, 2)).toEqual(["setAuth", "child"]);
      const token = jwt("s1");
      auth.answers.push(() => ({ data: { token } }));
      const asked = [source(), source({ fresh: true })];
      await new Promise((done) => setTimeout(done));
      expect([await Promise.race([asked[0], Promise.resolve("waits")]), auth.asked]).toEqual(["waits", []]);
      auth.set(session("s1"));
      expect(await asked[0]).toBe(token);
      await asked[1];
      expect(auth.asked).toContainEqual(["/token", { disableCookieCache: true }]);
      // One source, or the client would take what the children called for somebody else's.
      expect(client.setAuth).toHaveBeenCalledTimes(1);
      auth.set(session("s2"));
      expect(client.setAuth).toHaveBeenCalledTimes(2);
      auth.set(NONE);
      expect(client.clearAuth).toHaveBeenCalledTimes(1);
    });

    it.each([["nobody", NONE], ["a 401", failed(401)]])("%s: signed out, and a later sign-in is another source", async (_, answer) => {
      const { auth, client, source } = pending();
      const asked = source();
      auth.set(answer);
      expect([await asked, await source()]).toEqual([null, null]);
      // (Asked again when the window has the focus.)
      auth.set(PENDING);
      auth.set(failed(503));
      auth.set(session("s1"));
      expect([client.setAuth.mock.calls.length, client.clearAuth.mock.calls.length]).toEqual([2, 0]);
    });

    it.each([undefined, 503])("a failure (%s) is no answer: it goes on waiting, with the same source for the next one", async (status) => {
      const { auth, client, source } = pending();
      const asked = source();
      auth.set(failed(status));
      auth.set(PENDING);
      auth.set(failed(status));
      expect(await Promise.race([asked, Promise.resolve("waits")])).toBe("waits");
      auth.set(session("s1"));
      expect(await asked).toMatch(/^h\./);
      expect([client.setAuth.mock.calls.length, client.clearAuth.mock.calls.length]).toEqual([1, 0]);
    });

    it("taken out of the page while it waits: `/token` says who is signed in, and a failure of it says nothing", async () => {
      const { auth, client, source, unmount } = pending();
      const token = jwt("s1");
      auth.answers.push(() => ({ data: { token } }), () => ({ data: null, error: { status: 503 } }), () => ({ data: null, error: { status: 401 } }));
      const asked = source();
      unmount();
      expect(await asked).toBe(token);
      await expect(source()).rejects.toThrow("/token answered 503");
      expect(await source()).toBeNull();
      // Back, and not known yet: the client keeps it.
      render(createElement(EmberAuthProvider, { client, authClient: auth.client }));
      expect([client.setAuth.mock.calls.length, client.clearAuth.mock.calls.length]).toEqual([1, 0]);
      auth.set(NONE);
      expect(client.clearAuth).toHaveBeenCalledTimes(1);
    });

    it("no answer comes: each question ends as an error, and one that comes late is still taken", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { auth, source } = pending();
      const first = source().catch((e: Error) => e.message);
      vi.advanceTimersByTime(10_000);
      expect(await first).toBe("auth: Better Auth has not said yet who is signed in");
      const second = source();
      auth.set(NONE);
      expect(await second).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it.each([
    ["no network", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 503", () => Promise.resolve(new Response(null, { status: 503 }))],
  ])("the first `/get-session` fails, with Better Auth's own client (%s): asked again, and the visitor was never signed out", async (_, down) => {
    let asks = 0;
    const customFetchImpl = async (input: RequestInfo | URL) => {
      if (String(input instanceof Request ? input.url : input).includes("/token")) return Response.json({ token: jwt("s1") });
      return ++asks < 3 ? down() : Response.json({ session: { id: "s1", userId: "u" }, user: { id: "u" } });
    };
    const authClient = createAuthClient({ baseURL: "https://app.test", fetchOptions: { customFetchImpl, retry: 0 } });
    const client = target();
    render(createElement(EmberAuthProvider, { client, authClient }, createElement(Probe, { auth: authClient })));
    expect(await (client.setAuth.mock.calls[0]![0] as BetterAuthToken["fetchToken"])()).toMatch(/^h\./);
    expect([asks, client.setAuth.mock.calls.length, client.clearAuth.mock.calls.length]).toEqual([3, 1, 0]);
    expect(seen.some((s) => !s.isLoading && !s.isAuthenticated)).toBe(false);
  });

  describe("the first `/token` after a session signal, with Better Auth's own client (auth-refresh.md §5.1)", () => {
    const withGrant = (grant = "g") => () => Response.json({ token: jwt("s1", 20) }, { headers: { "set-auth-grant": grant } });
    const down = () => Promise.reject(new TypeError("Failed to fetch"));
    async function signedIn(baseURL: string, more: object = {}) {
      const sent: Array<string | null> = [];
      const hook = vi.fn();
      const answers: Array<() => Response | Promise<never>> = [];
      let asks = 0;
      const customFetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/get-session")) return asks++, Response.json({ session: { id: "s1", userId: "u" }, user: { id: "u" } });
        if (!url.pathname.endsWith("/token")) return Response.json({ status: true });
        const header = new Headers(init?.headers).get("x-ember-grant");
        sent.push(url.searchParams.has("disableCookieCache") ? (header ? `query and ${header}` : "query") : header);
        return (answers.shift() ?? (() => Response.json({ token: jwt("s1", 20) })))(); // (so near its end that each call asks)
      };
      const authClient = createAuthClient({ baseURL, fetchOptions: { customFetchImpl, retry: 0, onRequest: hook, ...more } });
      render(createElement(Probe, { auth: authClient }));
      await vi.waitFor(() => expect(last().isAuthenticated).toBe(true));
      const session = authClient.$store.atoms.session as { get(): { isRefetching: boolean } };
      const write = async () => {
        const before = asks;
        await act(() => authClient.updateUser({ name: "B" }));
        // Better Auth asks who is signed in a moment later: that answer is there before the write is over.
        await act(() => vi.waitFor(() => expect([asks > before, session.get().isRefetching]).toEqual([true, false]), { timeout: 2_000, interval: 5 }));
        await act(() => new Promise((r) => setTimeout(r, 20)));
      };
      return { sent, hook, answers, write, token: (o?: { fresh: boolean }) => last().fetchToken(o) };
    }

    it("asks the Auth object, until one was answered; the app's own hooks run too", async () => {
      const { sent, hook, answers, write, token } = await signedIn(PAGE);
      await token();
      await write();
      answers.push(down, down, () => new Response(null, { status: 503 }));
      await expect(token()).rejects.toThrow();
      await expect(token()).rejects.toThrow("answered 503");
      hook.mockClear();
      await token();
      expect(hook).toHaveBeenCalledTimes(1);
      await token();
      await token();
      await write();
      await token();
      expect(sent).toEqual([null, "none", "query", "none", "query", "none", null, "none"]);
    });

    it.each<[string, () => Response | Promise<never>]>([
      ["fails as a network does", down],
      ["is answered 403", () => new Response("<h1>no</h1>", { status: 403 })],
      ["is answered a page", () => new Response("<h1>no</h1>", { headers: { "content-type": "text/html" } })],
    ])("where the page's own origin refuses the header (%s), every call is answered, and the write shows", async (_, refuse) => {
      const { sent, answers, write, token } = await signedIn(PAGE);
      for (let i = 0; i < 2; i++) {
        await write();
        answers.push(refuse, withGrant());
        for (let j = 0; j < 4; j++) expect(await token()).toBeTruthy();
      }
      expect(sent).toEqual([..."12"].flatMap(() => ["none", "query", null, null, null]));
    });

    it("no second try when the session has ended, it is too often, or the server fails", async () => {
      const { sent, answers, write, token } = await signedIn(PAGE);
      await write();
      for (const status of [429, 500, 503]) {
        answers.push(() => new Response(null, { status }));
        await expect(token()).rejects.toThrow(`answered ${status}`);
      }
      answers.push(() => new Response(null, { status: 401 }));
      expect(await token()).toBeNull();
      expect(sent).toEqual(["none", "none", "query", "none"]);
    });

    it("while the server is down, each question is one request", async () => {
      const { sent, answers, write, token } = await signedIn(PAGE);
      await write();
      for (let i = 0; i < 6; i++) {
        answers.push(() => new Response(null, { status: 503 }));
        await expect(token()).rejects.toThrow("answered 503");
      }
      expect(sent).toEqual(["none", "query", "none", "query", "none", "query"]);
    });

    it("where the header is refused with a 503, the second question is answered, and the write shows", async () => {
      const { sent, answers, write, token } = await signedIn(PAGE);
      for (let i = 0; i < 2; i++) {
        await write();
        answers.push(() => new Response(null, { status: 503 }), withGrant());
        await expect(token()).rejects.toThrow("answered 503");
        for (let j = 0; j < 3; j++) expect(await token()).toBeTruthy();
      }
      expect(sent).toEqual([..."12"].flatMap(() => ["none", "query", null, null]));
    });

    it.each<[string, () => Response | Promise<never>, object, Array<string | null>]>([
      ["a grant that its cookie holds", withGrant("g".repeat(MAX_GRANT_COOKIE)), {}, [null, null]],
      ["one too long for it", withGrant("g".repeat(MAX_GRANT_COOKIE + 1)), {}, ["none", null]],
      ["no grant", () => Response.json({ token: jwt("s1", 20) }), {}, ["none", null]],
      ["a grant to a bearer, which gets no cookie", withGrant(), { auth: { type: "Bearer", token: "t" } }, ["none", null]],
      ["a grant with an answer that is no token", () => new Response(null, { status: 500, headers: { "set-auth-grant": "g" } }), {}, ["none", null]],
    ])("an answer to `disableCookieCache` with %s: whether the calls after it still send `none`", async (_, answer, more, after) => {
      for (const how of ["a fresh token", "the second try", "the question after a 5xx"] as const) {
        const { sent, answers, write, token } = await signedIn(PAGE, more);
        await write();
        if (how === "the second try") answers.push(down);
        if (how === "the question after a 5xx") {
          answers.push(() => new Response(null, { status: 503 }));
          await expect(token()).rejects.toThrow("answered 503");
        }
        answers.push(answer);
        await token(how === "a fresh token" ? { fresh: true } : undefined).catch(() => undefined);
        await token();
        await token();
        expect(sent, how).toEqual([...(how === "a fresh token" ? [] : ["none"]), "query", ...after]);
        cleanup();
        seen.length = 0;
      }
    });

    it("an answer to a call from before the signal does not count", async () => {
      const { sent, answers, write, token } = await signedIn(PAGE);
      await write();
      let go!: () => void;
      const held = new Promise<void>((r) => (go = r));
      answers.push((async () => (await held, Response.json({ token: jwt("s1", 20) }))) as never);
      const before = token();
      await write();
      go();
      await before;
      await token();
      await token();
      expect(sent).toEqual(["none", "none", null]);
    });

    it("not to another origin, whose CORS may refuse the header: nor is a call tried twice there", async () => {
      const { sent, answers, write, token } = await signedIn("https://auth.elsewhere.test");
      await write();
      answers.push(down);
      await expect(token()).rejects.toThrow();
      await token();
      expect(sent).toEqual([null, null]);
    });
  });

  describe("a signal whose question ends in a 5xx, with Better Auth's own client", () => {
    /** Signed in, with the client's calls answered by `on`. */
    async function signedIn(on: Record<string, () => Response>) {
      const asked: string[] = [];
      const me = { session: { id: "s1", userId: "u" }, user: { id: "u", name: "A" } };
      const answers: Record<string, () => Response> = { "/get-session": () => Response.json(me), "/token": () => Response.json({ token: jwt("s1") }) };
      const customFetchImpl = async (input: RequestInfo | URL) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/auth", "");
        asked.push(path);
        return answers[path]!();
      };
      const authClient = createAuthClient({ baseURL: "https://app.test", fetchOptions: { customFetchImpl, retry: 0 } });
      const client = target();
      render(createElement(EmberAuthProvider, { client, authClient }, createElement(Probe, { auth: authClient })));
      await vi.waitFor(() => expect(last().isAuthenticated).toBe(true));
      expect(client.setAuth).toHaveBeenCalledTimes(1);
      Object.assign(answers, on);
      asked.length = 0;
      /** What the client asks now, of the source it has. */
      const token = () => (client.setAuth.mock.calls.at(-1)![0] as BetterAuthToken["fetchToken"])();
      await token();
      return { asked, authClient, client, token, answers };
    }
    const down = () => new Response(null, { status: 503 });

    it("a sign-out: the client's token ends", async () => {
      const { authClient, client, token, asked, answers } = await signedIn({ "/sign-out": () => Response.json({ success: true }), "/get-session": down });
      answers["/token"] = () => new Response(null, { status: 401 });
      await act(() => authClient.signOut());
      await vi.waitFor(() => expect(client.setAuth).toHaveBeenCalledTimes(2));
      expect(await token()).toBeNull();
      // Not said to be the same person: what was on the screen goes before `/token` has answered.
      expect((client.setAuth.mock.calls as unknown[][])[1]![1]).toBeUndefined();
      // Better Auth keeps the session, and is believed.
      expect([last().isAuthenticated, client.clearAuth.mock.calls.length]).toEqual([true, 0]);
      expect(asked).toEqual(["/token", "/sign-out", "/get-session", "/token"]);
    });

    it("another change: the visitor stays signed in, with one source more, and a later 5xx is none", async () => {
      const { authClient, client, token, answers, asked } = await signedIn({ "/update-user": () => Response.json({ status: true }), "/get-session": down });
      await act(() => authClient.updateUser({ name: "B" }));
      await vi.waitFor(() => expect(client.setAuth).toHaveBeenCalledTimes(2));
      expect([await token(), last().isAuthenticated, client.clearAuth.mock.calls.length]).toEqual([expect.stringMatching(/^h\./), true, 0]);
      // The window has the focus again: no signal, so nothing is in doubt.
      const again = () => act(() => (authClient.$store.atoms.session!.get() as { refetch(): Promise<void> }).refetch());
      await again();
      // And a signal whose question was answered leaves no doubt for the next one.
      answers["/get-session"] = () => Response.json({ session: { id: "s1", userId: "u" }, user: { id: "u", name: "A" } });
      await act(() => authClient.updateUser({ name: "A" }));
      await vi.waitFor(() => expect(asked.filter((p) => p === "/get-session")).toHaveLength(3));
      await act(() => new Promise((r) => setTimeout(r, 20)));
      answers["/get-session"] = down;
      await again();
      expect([asked.filter((p) => p === "/get-session").length, client.setAuth.mock.calls.length, last().isAuthenticated]).toEqual([4, 2, true]);
    });

    it("a token of another session, while the session cannot be asked: not in a circle", async () => {
      const { client, answers, asked, authClient } = await signedIn({ "/get-session": down });
      answers["/token"] = () => Response.json({ token: jwt("s2") });
      const fresh = (client.setAuth.mock.calls.at(-1)![0] as BetterAuthToken["fetchToken"])({ fresh: true });
      await expect(fresh).rejects.toThrow("another session");
      await vi.waitFor(() => expect(asked).toContain("/get-session"));
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(authClient.$store.atoms.session!.get()).toMatchObject({ error: { status: 503 } });
      expect(client.setAuth).toHaveBeenCalledTimes(1);
    });
  });
});
