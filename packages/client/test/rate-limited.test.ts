// A token source that is rate limited (a 429 of an auth endpoint, #289) says when to ask again: the client waits that long,
// whatever wants a token meanwhile, and nobody is signed out.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmberError, isRateLimited, rateLimited, unsafeRef, watchAuth, type EmberClientOptions } from "../src/index.ts";
import { makeClient, messagesServer, SHARD } from "./helpers.ts";
import { useRealTime, useSimulatedTime } from "./sim-time.ts";

const S = 1000;
const START = 1_800_000_000_000;
beforeEach(() => {
  useSimulatedTime();
  vi.setSystemTime(START);
});
afterEach(useRealTime);

const me = unsafeRef<"query">("users:me");
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const claims = (t: string) => JSON.parse(atob(t.split(".")[1]!)) as { sub: string; exp: number };
let minted = 0;
const mint = (sub: string, seconds = 300) => `h.${btoa(JSON.stringify({ sub, n: ++minted, exp: Math.floor(Date.now() / S) + seconds })).replace(/=+$/, "")}.s`;
const refusal = (headers: Record<string, string>) => rateLimited(new Response("{}", { status: 429, headers }), "Too many requests. Please try again later.");

describe("rateLimited", () => {
  it("reads the wait from X-Retry-After, else Retry-After (seconds or a date)", () => {
    const wait = (h: Record<string, string>) => refusal(h).data;
    expect(wait({ "x-retry-after": "7", "retry-after": "9" })).toEqual({ retryAfterMs: 7 * S });
    expect(wait({ "retry-after": "9" })).toEqual({ retryAfterMs: 9 * S });
    expect(wait({ "retry-after": new Date(START + 20 * S).toUTCString() })).toEqual({ retryAfterMs: 20 * S });
    expect(wait({ "retry-after": new Date(START - 20 * S).toUTCString() })).toEqual({ retryAfterMs: 0 });
    expect(wait({ "retry-after": "soon" })).toEqual({});
    expect(wait({})).toEqual({});
  });

  it("isRateLimited tells it from other errors, and from an app's own RateLimited", () => {
    expect(refusal({})).toMatchObject({ code: "RateLimited", kind: "system", message: "Too many requests. Please try again later." });
    expect(isRateLimited(refusal({}))).toBe(true);
    expect(isRateLimited(Object.assign(new Error("another copy"), { code: "RateLimited" }))).toBe(true);
    expect(isRateLimited(new EmberError("RateLimited", "the component's", { name: "send", retryAfter: 5 }, { kind: "app" }))).toBe(false);
    expect(isRateLimited(new EmberError("auth_failed", "x"))).toBe(false);
    expect(isRateLimited(null)).toBe(false);
  });
});

/** A client whose source answers what `answer` does now; `asked`: when it was called, in seconds from the start. */
function start(answer: () => string | null, opts: Partial<EmberClientOptions> = {}) {
  const server = messagesServer({ verify: (t) => (claims(t).exp * S <= Date.now() ? null : { subject: claims(t).sub, exp: claims(t).exp }) });
  const s = {
    server,
    answer,
    asked: [] as number[],
    errors: [] as string[],
    value: undefined as unknown,
    statuses: [] as string[],
  };
  const c = makeClient(server, {
    auth: async () => {
      s.asked.push(Math.round((Date.now() - START) / S));
      return s.answer();
    },
    onError: (e) => void s.errors.push(e.code),
    ...opts,
  });
  const auth = watchAuth(c);
  auth.subscribe(() => void s.statuses.push(auth.getSnapshot().status));
  return Object.assign(s, { c, auth, open: () => c.subscribe(me, {}, {}, (x) => (s.value = x.value)) });
}
const limited = (seconds: number) => (): never => {
  throw refusal({ "x-retry-after": String(seconds) });
};

describe("a rate limited token source", () => {
  it("at the start: asked again once, when the wait is over, whatever wants a token meanwhile", async () => {
    const s = start(limited(40));
    s.open();
    const sent = s.c.mutation(unsafeRef<"mutation">("messages:send"), { channel: "a", body: "hi" });
    await pass(20 * S);
    expect(s.auth.getSnapshot().status).toBe("loading");
    await s.c.query(me, {}).catch(() => undefined);
    s.open();
    s.answer = () => mint("ana");
    await pass(19 * S);
    expect(s.asked).toEqual([0]);
    // One report for the source, and one for the socket that wanted the token.
    expect(s.errors.length).toBeLessThanOrEqual(2);
    await pass(2 * S);
    await sent;
    expect(s.asked).toEqual([0, 40]);
    expect(s.value).toBe("ana");
    expect(s.auth.getSnapshot().status).toBe("authenticated");
    s.c.close();
  });

  it("at a renewal: still signed in, the token goes on until it ends, and one retry comes after the wait", async () => {
    const s = start(() => mint("ana"));
    s.open();
    await pass(S);
    expect(s.value).toBe("ana");
    s.asked.length = s.statuses.length = 0;
    s.answer = limited(20);
    // Renewed 30 s before the end, at 270 s.
    await pass(275 * S);
    expect(s.asked).toEqual([270]);
    // A socket that was lost meanwhile opens again under the token there is.
    s.server.dropAll();
    await pass(5 * S);
    expect(s.server.open(SHARD)).toHaveLength(1);
    expect(await s.c.query(me, {})).toBe("ana");
    expect(s.asked).toEqual([270]);
    s.answer = () => mint("ana");
    await pass(10 * S);
    expect(s.asked).toEqual([270, 290]);
    expect(s.statuses).not.toContain("unauthenticated");
    expect(s.value).toBe("ana");
    s.c.close();
  });

  it("refused again: waits again; without a time, the usual backoff", async () => {
    const s = start(limited(10));
    s.open();
    await pass(25 * S);
    expect(s.asked).toEqual([0, 10, 20]);
    s.answer = () => {
      throw refusal({});
    };
    await pass(6 * S);
    s.answer = () => mint("ana");
    await pass(3 * S);
    expect(s.value).toBe("ana");
    s.c.close();
  });

  it("another sign-in does not wait for the source before it, and null still signs out", async () => {
    const s = start(limited(600));
    s.open();
    await pass(5 * S);
    s.c.setAuth(async () => mint("bob"));
    await pass(S);
    expect(s.value).toBe("bob");
    s.c.setAuth(async () => null);
    await pass(S);
    expect(s.value).toBe(null);
    expect(s.auth.getSnapshot().status).toBe("unauthenticated");
    expect(s.asked).toEqual([0]);
    s.c.close();
  });

  it("another source of the same person is asked at once", async () => {
    const s = start(() => mint("ana"));
    s.open();
    await pass(S);
    s.answer = limited(600);
    await pass(271 * S);
    let asked = 0;
    s.c.setAuth(async () => (asked++, mint("ana")), { samePerson: true });
    await pass(S);
    expect(asked).toBe(1);
    expect(s.value).toBe("ana");
    expect(s.auth.getSnapshot()).toEqual({ status: "authenticated", refreshing: false });
    s.c.close();
  });

  it("the server refuses the token early and the source is rate limited: asked again after the wait, and the socket gets the new one", async () => {
    const s = start(() => mint("ana"));
    s.open();
    await pass(S);
    s.asked.length = 0;
    s.answer = limited(15);
    s.server.expireAuth();
    await pass(14 * S);
    expect(s.asked.length).toBe(1);
    s.answer = () => mint("ana");
    await pass(3 * S);
    expect(s.asked.length).toBe(2);
    expect(s.value).toBe("ana");
    expect(s.auth.getSnapshot()).toEqual({ status: "authenticated", refreshing: false });
    s.c.close();
  });

  it("the device's clock set back does not make the wait longer", async () => {
    const s = start(limited(10));
    s.open();
    await pass(S);
    vi.setSystemTime(START - 86_400 * S);
    s.answer = () => mint("ana");
    await pass(90 * S);
    expect(s.value).toBe("ana");
    s.c.close();
  });
});
