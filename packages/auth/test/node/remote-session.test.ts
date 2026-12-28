/**
 * `createSessionCheck` (remote-session.ts): one deadline per lookup for the request and its answer together, and a
 * bounded answer cache that evicts in O(1). A lookup that gets no answer fails closed by throwing `AuthUnavailable`
 * (could not check, #424), never by answering false (an ended session).
 */
import { describe, expect, it, vi } from "vitest";
import { createSessionCheck, MAX_CACHED_SESSIONS } from "../../src/remote-session.ts";

const claims = (sid: string, exp = Math.floor(Date.now() / 1000) + 300) => ({ sub: "u1", sid, exp });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("session lookup: deadline and cache", () => {
  it("one deadline covers the request and the answer's body (a slow body after a slow response fails closed)", async () => {
    const lines: string[] = [];
    let signal: AbortSignal | undefined;
    let onSent = () => {};
    const sent = new Promise<void>((r) => (onSent = r));
    vi.useFakeTimers();
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      onSent();
      await sleep(60);
      const body = new ReadableStream<Uint8Array>({
        async start(c) {
          await sleep(60);
          c.enqueue(new TextEncoder().encode(JSON.stringify({ active: true })));
          c.close();
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const s = createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 100 }, { fetch, env: () => ({}), log: (l) => void lines.push(l) });
    try {
      const t0 = Date.now();
      const said = s.check(claims("s1")).then(() => "an answer", (e: { code?: string }) => [e.code, Date.now() - t0]);
      // (The request is signed first, by WebCrypto, which takes real time: the clock stands still until it is sent.)
      await sent;
      await vi.advanceTimersByTimeAsync(300);
      // The response came at 60 ms, and its body would have at 120.
      expect(await said).toEqual(["AuthUnavailable", 100]);
    } finally {
      vi.useRealTimers();
    }
    expect(signal?.aborted).toBe(true);
    expect(lines.at(-1)).toMatch(/session lookup \(https:\/\/origin\.test\/s\) failed: .*; sensitive call denied/);
    // Within the deadline: answered.
    const quick = vi.fn(async () => Response.json({ active: true })) as unknown as typeof globalThis.fetch;
    expect(await createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 100 }, { fetch: quick, env: () => ({}) }).check(claims("s1"))).toBe(true);
    // A fractional timeout works (`AbortSignal.timeout` refuses one in Node).
    expect(await createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 100.5 }, { fetch: quick, env: () => ({}) }).check(claims("s1"))).toBe(true);
  });

  it("a redirect is not followed: the signed request goes nowhere else, and the lookup failed", async () => {
    const lines: string[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 307, headers: { location: "https://elsewhere.test/s" } }));
    const s = createSessionCheck({ url: "https://origin.test/s", secret: "k" }, { fetch: fetch as unknown as typeof globalThis.fetch, env: () => ({}), log: (l) => void lines.push(l) });
    await expect(s.check(claims("s1"))).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(lines).toEqual([expect.stringMatching(/HTTP 307, a redirect, which is not followed: set sessionLookup\.url/)]);
    expect(fetch.mock.calls.map(([, init]) => init?.redirect)).toEqual(["manual"]);
  });

  it("a quick answer leaves no deadline timer pending (a cleared timer, not an uncancellable AbortSignal.timeout)", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const quick = vi.fn(async () => Response.json({ active: true })) as unknown as typeof globalThis.fetch;
      const s = createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 2000 }, { fetch: quick, env: () => ({}) });
      expect(await s.check(claims("s1"))).toBe(true);
      expect(await createSessionCheck({ check: () => ({ active: true }), timeoutMs: 2000 }, { fetch: quick, env: () => ({}) }).check(claims("s2"))).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a fetch that ignores the signal still fails at the deadline; a custom check too", async () => {
    const hang = (() => new Promise<Response>(() => undefined)) as unknown as typeof globalThis.fetch;
    const t0 = Date.now();
    await expect(createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 40 }, { fetch: hang, env: () => ({}), log: () => {} }).check(claims("s1"))).rejects.toMatchObject({ code: "AuthUnavailable" });
    await expect(createSessionCheck({ check: () => new Promise<never>(() => undefined), timeoutMs: 40 }, { fetch: hang, env: () => ({}), log: () => {} }).check(claims("s2"))).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(Date.now() - t0).toBeLessThan(400);
  });

  it("a non-200 answer whose body cancel never settles still fails closed at the deadline", async () => {
    const stuck = (async () => {
      const body = { cancel: () => new Promise<void>(() => undefined) };
      return { status: 503, body, json: async () => null } as unknown as Response;
    }) as unknown as typeof fetch;
    const started = Date.now();
    await expect(createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 40 }, { fetch: stuck, env: () => ({}), log: () => {} }).check(claims("s9"))).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("a lookup whose request ended does not hold the later calls of its session: one of them asks again", async () => {
    let calls = 0;
    const fetch = (async () => (++calls === 1 ? new Promise<Response>(() => undefined) : Response.json({ active: true }))) as unknown as typeof globalThis.fetch;
    const s = createSessionCheck({ url: "https://origin.test/s", secret: "k", timeoutMs: 40 }, { fetch, env: () => ({}), log: () => {} });
    // The request that asks first ends there: its deadline never fires, and nothing of it settles.
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementationOnce((() => 0) as unknown as typeof setTimeout);
    void s.check(claims("s1"));
    timers.mockRestore();
    expect(await Promise.all([s.check(claims("s1")), s.check(claims("s1"))])).toEqual([true, true]);
    expect(s.stats()).toMatchObject({ lookups: 2, failures: 0 });
    // While one that is alive asks, the others take its answer, a failure too.
    const down = createSessionCheck({ url: "https://origin.test/s", secret: "k" }, { fetch: (async () => new Response(null, { status: 500 })) as unknown as typeof globalThis.fetch, env: () => ({}), log: () => {} });
    const codes = await Promise.all([1, 2, 3].map(() => down.check(claims("s1")).catch((e: { code: string }) => e.code)));
    expect([codes, down.stats().lookups]).toEqual([["AuthUnavailable", "AuthUnavailable", "AuthUnavailable"], 1]);
  });

  it("a lost lookup is asked again once: a call whose timer fires after the whole answer takes it too, also when the one that asked again was lost", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const flush = () => new Promise<void>((r) => setImmediate(r));
    /** Runs `begin`; the timers it sets fire only when the function it gives is called. */
    const heldTimers = async <T>(begin: () => T) => {
      const held: Array<() => void> = [];
      const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void) => held.push(f)) as unknown as typeof setTimeout);
      const value = begin();
      await flush();
      timers.mockRestore();
      return { value, fire: () => held.splice(0).forEach((f) => f()) };
    };
    try {
      for (const lost of [1, 2]) {
        for (const answer of [{ active: true }, null]) {
          let asked = 0;
          const check = () => (++asked <= lost ? new Promise<never>(() => undefined) : (answer as { active: boolean }));
          const s = createSessionCheck({ check, timeoutMs: 40 }, { fetch, env: () => ({}), log: () => {} });
          const call = () => s.check(claims("s1")).catch((e: { code: string }) => e.code);
          const said = answer ? true : "AuthUnavailable";
          // The first asks, and its request ends there: none of its timers fires. The others wait.
          await heldTimers(call);
          const late = await heldTimers(() => [call(), call(), call()]);
          if (lost === 2) {
            // The one that asks again ends too, once it has asked.
            const next = await heldTimers(call);
            await vi.advanceTimersByTimeAsync(300);
            await heldTimers(next.fire);
            expect(asked).toBe(2);
          }
          const quick = call();
          await vi.advanceTimersByTimeAsync(300);
          expect([await quick, asked]).toEqual([said, lost + 1]);
          // Its question is over. Only now do the timers of those that waited with it fire.
          late.fire();
          await vi.advanceTimersByTimeAsync(300);
          expect([await Promise.all(late.value), asked]).toEqual([[said, said, said], lost + 1]);
          // A call that begins now asks for itself.
          expect([await call(), asked]).toEqual([said, lost + 2]);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("the cache stays bounded, evicting the oldest entry per insert; expired entries go when read", async () => {
    let t = 1_000_000;
    const answers = new Map<string, boolean>();
    const fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const { sid } = JSON.parse(String(init?.body)) as { sid: string };
      return Response.json({ active: answers.get(sid) ?? false });
    }) as unknown as typeof globalThis.fetch;
    const s = createSessionCheck({ url: "https://origin.test/s", secret: "k", cacheMs: 60_000 }, { fetch, env: () => ({}), now: () => t });
    const exp = Math.floor(t / 1000) + 3600;
    const n = MAX_CACHED_SESSIONS + 50;
    const started = process.cpuUsage();
    for (let i = 0; i < n; i++) await s.check({ sub: "u1", sid: `s${i}`, exp });
    // O(1) per insert: no scan of the full cache on each one past the bound. (CPU, which a busy machine does not stretch.)
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1_000).toBeLessThan(5_000);
    expect(fetch).toHaveBeenCalledTimes(n);
    // The newest are cached (no new lookup), the 50 oldest were evicted (looked up again).
    await s.check({ sub: "u1", sid: `s${n - 1}`, exp });
    expect(fetch).toHaveBeenCalledTimes(n);
    await s.check({ sub: "u1", sid: "s0", exp });
    expect(fetch).toHaveBeenCalledTimes(n + 1);
    expect(s.stats().cacheHits).toBe(1);
    // Past its expiry an entry is asked again.
    answers.set("live", true);
    expect(await s.check({ sub: "u1", sid: "live", exp })).toBe(true);
    t += 61_000;
    expect(await s.check({ sub: "u1", sid: "live", exp })).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(n + 3);
  });
});
