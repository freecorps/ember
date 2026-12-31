// `setAuth`, `ConvexProviderWithAuth` and `useConvexAuth`. The first two groups follow the scenarios of Convex's own
// `src/react/auth_websocket.test.tsx` and `ConvexAuthState.test.tsx` (get-convex/convex-js at npm/1.28.0), which reach
// into the frames and the inside of Convex's client: written anew over Ember's fake server. What must hold everywhere:
// while `isAuthenticated` is true, no call goes out without the token.
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { rateLimited } from "@freecorps/ember-client";
import type { FakeEmberServer } from "@freecorps/ember-client/testing";
import { AuthLoading, Authenticated, AuthRefreshing, ConvexProviderWithAuth, Unauthenticated, useConvexAuth, useMutation, useQuery, type AuthTokenFetcher, type ConvexReactClientOptions } from "../src/react.ts";
import type { FunctionReference } from "../src/server.ts";
import { api, HOME, jwt, makeClient, makeServer, ref, subjectOf, tick, until } from "./helpers.tsx";

/** Refuses the tokens in `bad`. */
function server(bad: string[] = []) {
  return makeServer({ query: true, verify: (t) => (bad.includes(t) ? null : { subject: subjectOf(t).sub, exp: subjectOf(t).exp }) });
}
/** A token that a renewal gives: only `exp` and `jti` move, so its rights are those of the one before. */
const renewed = (exp: number, jti: number) => `x.${Buffer.from(JSON.stringify({ sub: "ana", exp, jti })).toString("base64url")}.y`;
/** The tokens a server saw, in order: `hello`, `auth` and HTTP. */
const seen = (s: FakeEmberServer) => s.history.flatMap((h) => h.sent.flatMap((m) => (m !== "ping" && (m.t === "hello" || m.t === "auth") ? [m.token ?? null] : [])));
const calls = (f: { mock: { calls: unknown[][] } }) => f.mock.calls.map(([x]) => x);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("setAuth", () => {
  test("a constant token: asked for once, told once", async () => {
    const s = server();
    const { client } = makeClient(s);
    const fetchToken = vi.fn(async () => jwt("ana"));
    const onChange = vi.fn();
    client.setAuth(fetchToken, onChange);
    expect(await client.query(api.me)).toBe("ana");
    expect(calls(onChange)).toEqual([true]);
    expect(calls(fetchToken as never)).toEqual([{ forceRefreshToken: false }]);
    await client.close();
  });

  test("a cached token that the server refuses: one refresh by force, still signed in", async () => {
    const onChange = vi.fn();
    const onRefresh = vi.fn();
    const fetchToken = vi.fn(async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => (forceRefreshToken ? jwt("ana") : jwt("ana", 4e9, 1)));
    const { client } = makeClient(server([jwt("ana", 4e9, 1)]));
    client.setAuth(fetchToken, onChange, onRefresh);
    const watch = client.watchQuery(api.me);
    const shown: unknown[] = [];
    watch.onUpdate(() => shown.push(watch.localQueryResult()));
    expect(await client.query(api.me)).toBe("ana");
    expect(shown.filter((v) => v !== undefined)).toEqual(["ana"]);
    await until(() => calls(onRefresh).at(-1) === false);
    expect(calls(fetchToken as never)).toEqual([{ forceRefreshToken: false }, { forceRefreshToken: true }]);
    expect(calls(onChange)).toEqual([true]);
    expect(calls(onRefresh)).toEqual([true, false]);
    await client.close();
  });

  test("no cached token: asked for by force at once", async () => {
    const s = server();
    const { client } = makeClient(s);
    const fetchToken = vi.fn(async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => (forceRefreshToken ? jwt("ana") : null));
    const onChange = vi.fn();
    client.setAuth(fetchToken, onChange);
    expect(await client.query(api.me)).toBe("ana");
    expect(seen(s)).toEqual([jwt("ana")]);
    expect(calls(fetchToken as never)).toEqual([{ forceRefreshToken: false }, { forceRefreshToken: true }]);
    expect(calls(onChange)).toEqual([true]);
    await client.close();
  });

  test("tokens that are always refused: signed out for good, the calls go on as nobody", async () => {
    vi.useFakeTimers();
    let n = 0;
    const s = makeServer({ query: true, verify: () => null });
    const { client } = makeClient(s);
    const fetchToken = vi.fn(async () => jwt("ana", 4e9, n++));
    const onChange = vi.fn();
    client.setAuth(fetchToken, onChange);
    const watch = client.watchQuery(api.me);
    const shown: unknown[] = [];
    watch.onUpdate(() => shown.push(watch.localQueryResult()));
    await vi.advanceTimersByTimeAsync(6_900);
    expect(calls(onChange)).toEqual([true]);
    expect(shown.filter((v) => v !== undefined)).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls(onChange)).toEqual([true, false]);
    expect(watch.localQueryResult()).toBe(null);
    // Convex's own number: the cached one, and three by force.
    expect(calls(fetchToken as never)).toEqual([false, true, true, true].map((forceRefreshToken) => ({ forceRefreshToken })));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(n).toBe(4);
    await client.close();
  });

  test("a deleted account, on several shards, with reconnects and calls over HTTP: three tokens by force in all, then never again", async () => {
    vi.useFakeTimers();
    const s = makeServer({ query: true, verify: () => null });
    const { client } = makeClient(s, { ember: { fetch: s.fetch } });
    let n = 0;
    const fetchToken = vi.fn(async () => jwt("gone", 4e9, n++));
    const onChange = vi.fn();
    client.setAuth(fetchToken, onChange);
    for (const shard of ["org:1", "org:2", "org:3"]) client.ember.subscribe(api.me, {}, { shard }, () => {});
    const failed = client.ember.query(api.me, {}, { transport: "http" }).catch((e: { code: string }) => e.code);
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(700);
      s.dropAll();
    }
    expect(await failed).toBe("unauthenticated");
    expect(calls(onChange)).toEqual([true, false]);
    expect(calls(fetchToken as never).filter((x) => (x as { forceRefreshToken: boolean }).forceRefreshToken)).toHaveLength(3);
    const asked = n;
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(120_000);
      s.dropAll();
    }
    expect(n).toBe(asked);
    expect(seen(s).at(-1)).toBe(null);
    await client.close();
  });

  test.each(["expired", "revoked"])("a refused token (%s) whose source has no other: asked for by force once, and signed out on every shard", async (refused) => {
    const s = server();
    const { client } = makeClient(s);
    const fetchToken = vi.fn(async () => jwt("ana"));
    const onChange = vi.fn();
    client.setAuth(fetchToken, onChange);
    const who: Record<string, unknown> = {};
    for (const shard of ["org:1", "org:2"]) client.ember.subscribe(api.me, {}, { shard }, (x) => (who[shard] = x.value));
    await until(() => who["org:1"] === "ana" && who["org:2"] === "ana");
    if (refused === "expired") s.expireAuth("org:1");
    else s.revokeSockets("org:1");
    await until(() => who["org:1"] === null && who["org:2"] === null);
    expect(calls(fetchToken as never)).toEqual([{ forceRefreshToken: false }, { forceRefreshToken: true }]);
    expect(calls(onChange)).toEqual([true, false]);
    await client.close();
  });

  test("a token that two shards refuse one after the other: one refresh by force does for both", async () => {
    const bad = jwt("ana", 4e9, 1);
    const s = server([bad]);
    const { client } = makeClient(s);
    const fetchToken = vi.fn(async ({ forceRefreshToken }: { forceRefreshToken: boolean }) => jwt("ana", 4e9, forceRefreshToken ? 10 + fetchToken.mock.calls.length : 1));
    client.setAuth(fetchToken);
    const who: Record<string, unknown> = {};
    // The second one's answer comes once the first has its new token.
    client.ember.subscribe(api.me, {}, { shard: "org:1" }, (x) => (who["org:1"] = x.value));
    client.ember.subscribe(api.me, {}, { shard: "org:2" }, (x) => (who["org:2"] = x.value));
    await until(() => s.open("org:2").length);
    s.open("org:2")[0]!.hold();
    await until(() => who["org:1"] === "ana");
    s.open("org:2")[0]?.release();
    await until(() => who["org:2"] === "ana");
    expect(calls(fetchToken as never)).toEqual([{ forceRefreshToken: false }, { forceRefreshToken: true }]);
    await client.close();
  });

  test.each([false, true])("one shard takes every token and another refuses every one (revoked: %s): a bounded number is asked for by force, and the first goes on", async (revoked) => {
    vi.useFakeTimers({ now: 1_000_000_000_000 });
    const whoami = ref<FunctionReference<"mutation", "public", Record<string, never>, string | null>>("items:whoami");
    let shard: string | undefined;
    const bad = () => shard === "org:1";
    const s = makeServer({ query: true, ident: true, mutations: { "items:whoami": (_db, _args, ctx) => ctx.identity?.subject ?? null }, verify: (t) => (!revoked && bad() ? null : { subject: subjectOf(t).sub, exp: 4e9 }), revoked: () => revoked && bad() });
    const receive = s.receive.bind(s);
    s.receive = (ws, ...rest) => {
      shard = new URL(ws.url).searchParams.get("shard") ?? undefined;
      receive(ws, ...rest);
      shard = undefined;
    };
    const { client } = makeClient(s);
    let n = 0;
    const forced: number[] = [];
    const onChange = vi.fn();
    const onRefresh = vi.fn();
    client.setAuth(async ({ forceRefreshToken }) => (forceRefreshToken && forced.push(Date.now()), jwt("ana", 4e9, n++)), onChange, onRefresh);
    const who: Record<string, unknown> = {};
    for (const at of [HOME, "org:1"]) client.ember.subscribe(api.me, {}, { shard: at }, (x) => (who[at] = x.value));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // Ember's own steps for a socket that is refused (auth-refresh.md §5.1), then nothing more.
    const steps = [0, 1, 3, 7, 15, 31, 63];
    expect(forced.map((t) => Math.round((t - 1e12) / 1000))).toEqual(steps);
    expect([who, calls(onChange), calls(onRefresh).at(-1)]).toEqual([{ [HOME]: "ana", "org:1": null }, [true], false]);
    expect(await client.mutation(whoami)).toBe("ana");
    // A write in the shard that refuses waits. It never goes as nobody.
    const there = vi.fn();
    client.ember.mutation(whoami, {}, { shard: "org:1" }).then(there, there);
    await vi.advanceTimersByTimeAsync(120_000);
    expect([calls(there), forced.length]).toEqual([[], steps.length]);
    // The same again for a socket that comes back, however often it does.
    for (let i = 0; i < 40; i++) {
      s.dropAll("org:1");
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(forced.length).toBe(2 * steps.length);
    expect([who, calls(onChange), calls(there)]).toEqual([{ [HOME]: "ana", "org:1": null }, [true], []]);
    await client.close();
  });

  test.each(["expired", "revoked"])("a source replaced while it was asked by force (%s): what it answers signs nobody out", async (refused) => {
    const s = server();
    const { client } = makeClient(s);
    let give: ((t: null) => void) | undefined;
    const first = vi.fn();
    const second = vi.fn();
    client.setAuth(({ forceRefreshToken }) => (forceRefreshToken ? new Promise((r) => (give = r)) : Promise.resolve(jwt("ana"))), first);
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await until(() => watch.localQueryResult() === "ana");
    if (refused === "expired") s.expireAuth(HOME);
    else s.revokeSockets(HOME);
    await until(() => give);
    client.setAuth(async () => jwt("bob"), second);
    give!(null);
    await until(() => watch.localQueryResult() === "bob");
    await tick(20);
    expect(watch.localQueryResult()).toBe("bob");
    expect([calls(first), calls(second)]).toEqual([[true], [true]]);
    await client.close();
  });

  test("a forced fetch that fails signs out too", async () => {
    const s = server([jwt("ana")]);
    const error = vi.fn();
    const { client } = makeClient(s, { logger: { logVerbose() {}, log() {}, warn() {}, error } });
    const onChange = vi.fn();
    client.setAuth(async ({ forceRefreshToken }) => {
      if (forceRefreshToken) throw new Error("no network");
      return jwt("ana");
    }, onChange);
    client.watchQuery(api.me).onUpdate(() => {});
    await until(() => calls(onChange).at(-1) === false);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: "no network" }));
    await client.close();
  });

  test("a forced fetch that is rate limited signs nobody out: asked again when it may be (#289)", async () => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s);
    const onChange = vi.fn();
    const forced: number[] = [];
    client.setAuth(async ({ forceRefreshToken }) => {
      if (!forceRefreshToken) return jwt("ana");
      if (forced.push((Date.now() - 1e12) / 1000) === 1) throw rateLimited(new Response(null, { status: 429, headers: { "x-retry-after": "20" } }));
      return jwt("ana", 4e9, 1);
    }, onChange);
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(forced).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forced).toHaveLength(2);
    expect(seen(s).at(-1)).toBe(jwt("ana", 4e9, 1));
    expect([watch.localQueryResult(), calls(onChange)]).toEqual(["ana", [true]]);
    await client.close();
  });

  // (The client gives a revoked token seven tries in 63 s: a wait may be shorter or longer.)
  test.each([50, 70, 120].flatMap((wait) => [[wait, "good"], [wait, "gone"]] as const))("revoked, with a wait of %i s: the session that is %s is known to be when it is over (#289)", async (wait, session) => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s);
    const heard: [boolean, number][] = [];
    const at = () => Math.round((Date.now() - 1e12) / 1000);
    let forced = 0;
    client.setAuth(
      async ({ forceRefreshToken }) => {
        if (!forceRefreshToken) return jwt("ana", 1e9 + 900);
        if (++forced === 1) throw rateLimited(new Response(null, { status: 429, headers: { "x-retry-after": String(wait) } }));
        return session === "good" ? jwt("ana", 1e9 + 1000, 1) : null;
      },
      (is) => void heard.push([is, at()]),
    );
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync((wait + 2) * 1_000);
    expect(forced).toBe(2);
    expect(seen(s).at(-1)).toBe(session === "good" ? jwt("ana", 1e9 + 1000, 1) : null);
    expect([watch.localQueryResult(), heard.at(-1)]).toEqual(session === "good" ? ["ana", [true, 0]] : [null, [false, wait + 1]]);
    await client.close();
  });

  // From 90 s on, `fetchToken` fails for `down` s; the token ends at 100 s, and the shard says so at 101 s.
  test.each([20, 60, 300].flatMap((down) => [[down, "503"], [down, "429, then 503"]] as const))("an outage of the app's server of %i s (%s), as the token expires, signs nobody out (#289)", async (down, how) => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s);
    const onChange = vi.fn();
    const at = () => (Date.now() - 1e12) / 1000;
    let failed = 0;
    client.setAuth(async () => {
      if (at() < 90) return jwt("ana", 1e9 + 100);
      if (at() >= 90 + down) return jwt("ana", 1e9 + 3600, 1);
      if (failed++ === 0 && how !== "503") throw rateLimited(new Response(null, { status: 429, headers: { "x-retry-after": "12" } }));
      throw new Error("503");
    }, onChange);
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(101_000);
    s.expireAuth(HOME);
    await vi.advanceTimersByTimeAsync((down + 30) * 1_000);
    expect(failed).toBeGreaterThan(0);
    expect(seen(s).at(-1)).toBe(jwt("ana", 1e9 + 3600, 1));
    expect([watch.localQueryResult(), calls(onChange)]).toEqual(["ana", [true]]);
    await client.close();
  });

  test.each<[string, string[]]>([["revoked", []], ["refused from the start", [jwt("ana")]]])("the same for a 429 that names no time, however often it comes (#289; a token %s)", async (_, bad) => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server(bad);
    const { client } = makeClient(s);
    const onChange = vi.fn();
    let forced = 0;
    client.setAuth(async ({ forceRefreshToken }) => {
      if (!forceRefreshToken) return jwt("ana");
      if (++forced <= 5) throw rateLimited(new Response(null, { status: 429 }));
      return jwt("ana", 4e9, 1);
    }, onChange);
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(seen(s).at(-1)).toBe(jwt("ana", 4e9, 1));
    expect([watch.localQueryResult(), calls(onChange)]).toEqual(["ana", [true]]);
    await client.close();
  });

  test.each(["good", "gone"])("a 429 that names no time and lasts for minutes: the session that is %s is known to be soon after it (#1167)", async (session) => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s);
    const heard: boolean[] = [];
    const at = () => (Date.now() - 1e12) / 1000;
    client.setAuth(
      async ({ forceRefreshToken }) => {
        if (!forceRefreshToken) return jwt("ana", 1e9 + 900);
        if (at() < 200) throw rateLimited(new Response(null, { status: 429 }));
        return session === "good" ? jwt("ana", 1e9 + 1000, 1) : null;
      },
      (is) => void heard.push(is),
    );
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(198_000);
    expect(heard).toEqual([true]);
    await vi.advanceTimersByTimeAsync(32_000);
    expect(seen(s).at(-1)).toBe(session === "good" ? jwt("ana", 1e9 + 1000, 1) : null);
    expect([watch.localQueryResult(), heard]).toEqual(session === "good" ? ["ana", [true]] : [null, [true, false]]);
    await client.close();
  });

  describe("a renewal under way brings a good token, and every later question gets a 503: nobody is signed out (#1167)", () => {
    const [first, good] = [renewed(1e9 + 100, 1), renewed(1e9 + 900, 2)];
    /**
     * Renewed from 80 s on. `answers`: what the renewal (a promise), and then each question after it, comes to. `at`: when the
     * first token is revoked, in ms. `drop`: its sockets are lost then, and are told at their next `hello`.
     */
    async function outage(answers: Array<() => Promise<string>>, { at = 81_000, drop = false, openDelayMs = 0, during = async (_: ReturnType<typeof makeClient>["client"]) => {} } = {}) {
      vi.useFakeTimers({ now: 1e12 });
      let revoked = false;
      const s = makeServer({ query: true, openDelayMs, revoked: (t) => revoked && t === first, verify: (t) => ({ subject: "ana", exp: subjectOf(t).exp }) });
      const { client } = makeClient(s, { authRefreshTokenLeewaySeconds: 20 });
      const onChange = vi.fn();
      let forced = 0;
      client.setAuth(async ({ forceRefreshToken }) => {
        if (!forceRefreshToken) return first;
        const answer = answers[forced++];
        if (answer) return answer();
        throw new Error("503");
      }, onChange);
      const watch = client.watchQuery(api.me);
      watch.onUpdate(() => {});
      await vi.advanceTimersByTimeAsync(at);
      revoked = true;
      if (drop) s.dropAll();
      else s.revokeSockets(HOME);
      await during(client);
      await vi.advanceTimersByTimeAsync(120_000);
      expect([watch.localQueryResult(), seen(s).at(-1) === good, calls(onChange)]).toEqual(["ana", true, [true]]);
      await client.close();
    }
    const after = <T,>(ms: number, f: () => T) => new Promise<T>((done, fail) => setTimeout(() => { try { done(f()); } catch (e) { fail(e as Error); } }, ms));
    const refusal = (seconds?: number) => rateLimited(new Response(null, { status: 429, headers: seconds === undefined ? {} : { "x-retry-after": String(seconds) } }));

    test("an open socket", () => outage([() => after(3_000, () => good), async () => { throw refusal(60); }]));

    // The network is slow: `hello` leaves with the token that was revoked meanwhile, and the renewal has begun by then. The
    // good token comes while the socket waits for its next try, or once the wait is over and that try has not come.
    test.each([[7, 5_000], [60, 5_000], [undefined, 1_500], [2, 2_100]])("a socket refused at its `hello`, with a 429 that says %s s", (seconds, ms) =>
      outage([() => after(ms, () => good), async () => { throw refusal(seconds); }], { at: 79_900, drop: true, openDelayMs: 1_100 }));

    test("the question by force is under way as it comes, and fails", () => outage([() => after(1_500, () => good), () => after(1_000, () => { throw new Error("503"); })]));

    test("a call in the wait asks the app too, and is not given the revoked token in place of an answer", async () => {
      const limited = async () => { throw refusal(); };
      await outage([() => after(2_500, () => good), limited, limited], {
        during: async (client) => {
          await vi.advanceTimersByTimeAsync(500);
          void client.action(ref("items:act") as FunctionReference<"action">).catch(() => {});
        },
      });
    });
  });

  // The session has ended. The renewal under way answers `late` s after that, with a token from before it: refused too, by a
  // socket that has no try left. `waits`: what the 429s say, until 145 s. `takes`: how long the app takes to answer, in s.
  test.each<[waits: (number | undefined)[], takes: number, late: number]>([
    [[70], 0, 20],
    [[70], 0, 40],
    [[100], 0, 40],
    [[undefined], 0, 40],
    // It comes, and is refused, as a question by force is under way.
    [[35, undefined], 3, 39],
    [[20, 20, undefined], 3, 47],
  ])("a session that ended, 429s that say %j s, answers that take %i s, and a renewal's token %i s late: signed out once the source says so (#1167)", async (waits, takes, late) => {
    vi.useFakeTimers({ now: 1e12 });
    const at = () => (Date.now() - 1e12) / 1000;
    const pause = (seconds: number) => new Promise((r) => setTimeout(r, seconds * 1000));
    let ended = false;
    let forced = 0;
    const s = makeServer({ query: true, revoked: () => ended, verify: (t) => ({ subject: "ana", exp: subjectOf(t).exp }) });
    const { client } = makeClient(s, { authRefreshTokenLeewaySeconds: 20 });
    const heard: [boolean, number][] = [];
    client.setAuth(
      async ({ forceRefreshToken }) => {
        if (!forceRefreshToken) return renewed(1e9 + 100, 1);
        if (forced++ === 0) {
          await pause(late + 1);
          return renewed(1e9 + 900, 2);
        }
        const [seconds, limited] = [waits[Math.min(forced - 2, waits.length - 1)], at() < 145];
        await pause(takes);
        if (limited) throw rateLimited(new Response(null, { status: 429, headers: seconds === undefined ? {} : { "x-retry-after": String(seconds) } }));
        return null;
      },
      (is) => void heard.push([is, at()]),
    );
    client.watchQuery(api.me).onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(81_000);
    ended = true;
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(heard.map(([is]) => is)).toEqual([true, false]);
    // The last wait is over by then: 100 s after the revocation at most, or 30 s after the limit.
    expect(heard[1]![1]).toBeLessThanOrEqual(185);
    await client.close();
  });

  test.each([null, undefined])("a forced question that answers %s ends the session, also when a renewal gave another token meanwhile", async (none) => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s, { authRefreshTokenLeewaySeconds: 20 });
    const onChange = vi.fn();
    let forced = 0;
    client.setAuth(async ({ forceRefreshToken }) => {
      if (!forceRefreshToken) return renewed(1e9 + 100, 1);
      const [ms, token] = ++forced === 1 ? [1_500, renewed(1e9 + 900, 2)] as const : [1_000, none] as const;
      return new Promise((r) => setTimeout(() => r(token), ms));
    }, onChange);
    client.watchQuery(api.me).onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(81_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls(onChange)).toEqual([true, false]);
    await client.close();
  });

  test("the device's clock set back during the wait: the revoked token is not given again (#1167)", async () => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s);
    const onChange = vi.fn();
    let forced = 0;
    client.setAuth(async ({ forceRefreshToken }) => {
      if (!forceRefreshToken) return jwt("ana", 1e9 + 900);
      if (++forced === 1) throw rateLimited(new Response(null, { status: 429, headers: { "x-retry-after": "20" } }));
      return jwt("ana", 1e9 + 900, 1);
    }, onChange);
    const watch = client.watchQuery(api.me);
    watch.onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.setSystemTime(Date.now() - 1_800_000);
    await vi.advanceTimersByTimeAsync(70_000);
    expect([forced, seen(s).at(-1)]).toEqual([2, jwt("ana", 1e9 + 900, 1)]);
    expect([watch.localQueryResult(), calls(onChange)]).toEqual(["ana", [true]]);
    await client.close();
  });

  test("the device's clock set back after a forced token that came: revoked again, the next one is asked for (#1167)", async () => {
    vi.useFakeTimers({ now: 1e12 });
    const s = server();
    const { client } = makeClient(s);
    let forced = 0;
    client.setAuth(async ({ forceRefreshToken }) => (forceRefreshToken ? renewed(1e9 + 900, ++forced) : renewed(1e9 + 900, 0)));
    client.watchQuery(api.me).onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(forced).toBe(1);
    vi.setSystemTime(Date.now() - 1_800_000);
    s.revokeSockets(HOME);
    await vi.advanceTimersByTimeAsync(2_000);
    expect([forced, seen(s).at(-1)]).toEqual([2, renewed(1e9 + 900, 2)]);
    await client.close();
  });

  test("no token at all: told false once", async () => {
    const s = server();
    const { client } = makeClient(s);
    const onChange = vi.fn();
    client.setAuth(async () => null, onChange);
    expect(await client.query(api.me)).toBe(null);
    await tick(20);
    expect(calls(onChange)).toEqual([false]);
    await client.close();
  });

  test("a source replaced: the first one is not heard of any more, whatever comes of its token", async () => {
    const s = server([jwt("bad")]);
    const { client } = makeClient(s);
    const first = vi.fn();
    const second = vi.fn();
    client.watchQuery(api.me).onUpdate(() => {});
    let give!: (t: string) => void;
    client.setAuth(() => new Promise((r) => (give = r)), first);
    await tick();
    client.setAuth(async () => jwt("ana"), second);
    give(jwt("bad"));
    expect(await client.query(api.me)).toBe("ana");
    await tick(20);
    expect(calls(first)).toEqual([]);
    expect(calls(second)).toEqual([true]);
    expect(seen(s)).not.toContain(jwt("bad"));
    await client.close();
  });

  test("a token is asked for again, by force, `authRefreshTokenLeewaySeconds` before it expires", async () => {
    vi.useFakeTimers({ now: 1_000_000_000_000 });
    const at = (s: number) => 1_000_000_000 + s;
    const s = server();
    const { client } = makeClient(s, { authRefreshTokenLeewaySeconds: 20 });
    let n = 0;
    const fetchToken = vi.fn(async () => jwt("ana", at(60 + 60 * n++)));
    client.setAuth(fetchToken);
    client.watchQuery(api.me).onUpdate(() => {});
    await vi.advanceTimersByTimeAsync(39_000);
    expect(fetchToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls(fetchToken as never)).toEqual([{ forceRefreshToken: false }, { forceRefreshToken: true }]);
    expect(seen(s)).toEqual([jwt("ana", at(60)), jwt("ana", at(120))]);
    await client.close();
  });

  test("`expectAuth`: nothing is sent before the first token", async () => {
    const s = server();
    const { client } = makeClient(s, { expectAuth: true });
    const asked = client.query(api.me);
    const written = client.mutation(api.add, { list: "a", n: 1 });
    await tick(30);
    expect(s.history.flatMap((h) => h.sent)).toEqual([]);
    client.setAuth(async () => jwt("ana"));
    expect(await asked).toBe("ana");
    await written;
    expect(seen(s)).toEqual([jwt("ana")]);
    // The next `setAuth` is as without the option.
    client.setAuth(async () => jwt("bob"));
    await until(() => seen(s).at(-1) === jwt("bob"));
    expect(await client.query(api.me)).toBe("bob");
    await client.close();
  });

  test("a string in place of the function is refused, as on Convex", () => {
    const { client } = makeClient(server());
    expect(() => client.setAuth("token" as never)).toThrow("setAuth takes a function");
    void client.close();
  });
});

type Provider = { isLoading: boolean; isAuthenticated: boolean; token: AuthTokenFetcher };
/** An app under `ConvexProviderWithAuth`: what it shows, and every state it rendered with. */
function app(s: FakeEmberServer, provider: Provider, options: ConvexReactClientOptions = {}, children: ReactNode = null) {
  const x = makeClient(s, options);
  const states: string[] = [];
  let now = provider;
  const useAuth = () => {
    const { isLoading, isAuthenticated, token } = now;
    return useMemo(() => ({ isLoading, isAuthenticated, fetchAccessToken: token as (a: { forceRefreshToken: boolean }) => Promise<string | null> }), [isLoading, isAuthenticated, token]);
  };
  function Show() {
    const { isLoading, isAuthenticated, isRefreshing } = useConvexAuth();
    const state = isLoading ? "loading" : isAuthenticated ? (isRefreshing ? "refreshing" : "in") : "out";
    if (states.at(-1) !== state) states.push(state);
    return <p data-testid="state">{state}</p>;
  }
  const tree = () => (
    <ConvexProviderWithAuth client={x.client} useAuth={useAuth}>
      <Show />
      {children}
    </ConvexProviderWithAuth>
  );
  const view = render(tree());
  return {
    ...x,
    states,
    set: (next: Partial<Provider>) => {
      now = { ...now, ...next };
      view.rerender(tree());
    },
    state: () => screen.getByTestId("state").textContent,
    unmount: view.unmount,
  };
}

describe("ConvexProviderWithAuth", () => {
  test("loading, then signed in, then signed out", async () => {
    const s = server();
    const x = app(s, { isLoading: true, isAuthenticated: false, token: async () => null });
    expect(x.state()).toBe("loading");
    x.set({ isLoading: false, isAuthenticated: true, token: async () => jwt("ana") });
    expect(x.state()).toBe("loading");
    await until(() => x.state() === "in");
    x.set({ isAuthenticated: false });
    expect(x.state()).toBe("out");
    await tick(20);
    expect(x.states).toEqual(["loading", "in", "out"]);
    x.unmount();
  });

  test("the helpers show what `useConvexAuth` says", async () => {
    let give!: (t: string) => void;
    const x = app(
      server(),
      { isLoading: false, isAuthenticated: true, token: () => new Promise((r) => (give = r)) },
      {},
      <>
        <AuthLoading>L</AuthLoading>
        <Authenticated>A</Authenticated>
        <Unauthenticated>U</Unauthenticated>
        <AuthRefreshing>R</AuthRefreshing>
      </>,
    );
    const text = () => document.body.textContent;
    expect(text()).toBe("loadingL");
    await until(() => give);
    await act(async () => give(jwt("ana")));
    await until(() => text() === "inA");
    x.set({ isAuthenticated: false });
    expect(text()).toBe("outU");
    x.unmount();
  });

  test("another `fetchAccessToken` (an organization switch): loading, then in, never the value of the one before", async () => {
    const s = server();
    const values: unknown[] = [];
    function Me() {
      const { isAuthenticated } = useConvexAuth();
      const me = useQuery(api.me, isAuthenticated ? {} : "skip");
      values.push(isAuthenticated ? me : "-");
      return null;
    }
    const x = app(s, { isLoading: false, isAuthenticated: true, token: async () => jwt("ana") }, {}, <Me />);
    await until(() => values.at(-1) === "ana");
    values.length = 0;
    x.states.length = 0;
    x.set({ token: () => tick(20).then(() => jwt("bob")) });
    await until(() => values.at(-1) === "bob");
    // (The render of the change itself is still the one before's.)
    expect(values.slice(values.lastIndexOf("ana") + 1).filter((v) => v !== "-" && v !== undefined)).toEqual(expect.arrayContaining(["bob"]));
    expect(values.slice(values.indexOf("-"))).not.toContain("ana");
    // Not "out" in between: an app would show its sign-in page.
    expect(x.states).toEqual(["in", "loading", "in"]);
    x.unmount();
  });

  test("another client: what the one before still says is not heard", async () => {
    const told: ((now: boolean) => void)[] = [];
    const make = () => ({ ...makeClient(server()).client, setAuth: (_: unknown, onChange: (now: boolean) => void) => void told.push(onChange), clearAuth() {} });
    const auth = { isLoading: false, isAuthenticated: true, fetchAccessToken: async () => null };
    const Show = () => <p data-testid="state">{JSON.stringify(useConvexAuth().isAuthenticated)}</p>;
    const tree = (client: unknown) => (
      <ConvexProviderWithAuth client={client as never} useAuth={() => auth}>
        <Show />
      </ConvexProviderWithAuth>
    );
    const view = render(tree(make()));
    view.rerender(tree(make()));
    expect(told).toHaveLength(2);
    act(() => told[0]!(true));
    expect(screen.getByTestId("state").textContent).toBe("false");
    act(() => told[1]!(true));
    expect(screen.getByTestId("state").textContent).toBe("true");
    view.unmount();
  });

  test("outside the provider `useConvexAuth` throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => useConvexAuth())).toThrow("Could not find `ConvexProviderWithAuth`");
    vi.restoreAllMocks();
  });
});

// The README's difference: `isAuthenticated` is true once the source gave a token, a little before the server has seen it.
describe("while `isAuthenticated` is true, every call goes out with the token", () => {
  /** Asks and writes in the very render and effect that first say "signed in". */
  function Eager({ log }: { log: unknown[] }) {
    const { isAuthenticated } = useConvexAuth();
    const add = useMutation(api.add);
    const me = useQuery(api.me, isAuthenticated ? {} : "skip");
    if (isAuthenticated && log.at(-1) !== me) log.push(me);
    useMemo(() => {
      if (isAuthenticated) void add({ list: "eager", n: 1 }).catch((e: { code: string }) => log.push(e.code));
    }, [isAuthenticated, add]);
    return null;
  }

  test("a slow token: nothing of the render before it, and nobody's value never shows", async () => {
    const by: unknown[] = [];
    const s = makeServer({
      verify: (t) => ({ subject: subjectOf(t).sub, exp: subjectOf(t).exp }),
      mutations: { "items:add": (_db, _args, ctx) => (by.push(ctx.identity?.subject ?? null), "id") },
    });
    const log: unknown[] = [];
    let give!: (t: string) => void;
    const x = app(s, { isLoading: false, isAuthenticated: true, token: () => new Promise((r) => (give = r)) }, {}, <Eager log={log} />);
    // A subscription made before: nobody's question.
    x.client.watchQuery(api.count).onUpdate(() => {});
    await tick(40);
    expect(x.state()).toBe("loading");
    expect([log, by]).toEqual([[], []]);
    await act(async () => give(jwt("ana")));
    await until(() => log.at(-1) === "ana" && by.length);
    expect(log.filter((v) => v !== undefined)).toEqual(["ana"]);
    expect(by).toEqual(["ana"]);
    expect(x.states).toEqual(["loading", "in"]);
    x.unmount();
  });

  test("a token the server refuses: true, then false; what was written meanwhile waits, never run as nobody", async () => {
    vi.useFakeTimers();
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const by: unknown[] = [];
    const s = makeServer({ openDelayMs: 20, verify: () => null, mutations: { "items:add": (_db, _args, ctx) => (by.push(ctx.identity?.subject ?? null), "id") } });
    const log: unknown[] = [];
    let n = 0;
    const x = app(s, { isLoading: false, isAuthenticated: true, token: async () => jwt("ana", 4e9, n++) }, {}, <Eager log={log} />);
    x.client.watchQuery(api.count).onUpdate(() => {});
    await pass(10);
    expect(x.state()).toBe("in");
    await pass(6_900);
    expect(x.state()).toBe("refreshing");
    await pass(400);
    expect(x.states).toEqual(["loading", "in", "refreshing", "out"]);
    // Shown while signed in: nothing. Not nobody's null.
    expect(log.filter((v) => v !== undefined)).toEqual([]);
    // README, "Differences": ana's write waits for ana to sign in again. It never runs as nobody.
    expect(by).toEqual([]);
    expect(x.client.ember.connectionState().pendingMutations).toBe(1);
    x.unmount();
  });

  test("the session ends later: refreshing with the next token on its way, and in again", async () => {
    const s = server();
    let n = 0;
    let give: ((t: string) => void) | undefined;
    const token: AuthTokenFetcher = () => (n++ ? new Promise((r) => (give = r)) : Promise.resolve(jwt("ana")));
    const x = app(s, { isLoading: false, isAuthenticated: true, token }, {}, <Eager log={[]} />);
    await until(() => s.open(HOME)[0]?.identity?.subject === "ana");
    await act(async () => s.expireAuth(HOME));
    await until(() => x.state() === "refreshing" && give);
    await act(async () => give!(jwt("ana", 4e9, 2)));
    await until(() => x.state() === "in");
    expect(x.states).toEqual(["loading", "in", "refreshing", "in"]);
    x.unmount();
  });
});
