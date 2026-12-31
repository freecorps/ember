/**
 * The JWKS refresh after the TTL (`verify-core.ts`), with a fake clock and a counting `jwks.fetch` (the Auth DO's
 * `getJwks`). A background refresh workerd cancels with the response must not be started again by every request: it
 * runs under the request's `waitUntil`, or not at all (the cached keys keep verifying, an unknown `kid` still fetches).
 */
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet, type JWK } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifier } from "../../src/verify-core.ts";
import { createVerifier as createBetterAuthVerifier } from "../../src/verify.ts";

const TTL = 15 * 60_000;
const COOLDOWN = 30_000;

type Key = { kid: string; jwk: JWK; sign: (sub: string, claims?: Record<string, unknown>) => Promise<string> };

async function key(kid: string): Promise<Key> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA" };
  return {
    kid,
    jwk,
    sign: (sub, claims) =>
      new SignJWT({ sid: `s-${sub}`, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, ...claims })
        .setProtectedHeader({ alg: "EdDSA", kid })
        .setSubject(sub)
        .sign(privateKey),
  };
}

let k1: Key;
let k2: Key;
beforeAll(async () => {
  k1 = await key("k1");
  k2 = await key("k2");
});

/** A verifier on a fake clock, `fetch` standing in for `stub.getJwks()` (counted). */
function setup(fetchImpl?: () => Promise<JSONWebKeySet>, staticKeys: JSONWebKeySet | null = { keys: [k1.jwk] }) {
  const clock = { t: 1_700_000_000_000 };
  const calls = { fetch: 0 };
  const v = createVerifier({
    jwks: {
      static: staticKeys,
      fetch: () => (calls.fetch++, fetchImpl ? fetchImpl() : Promise.resolve({ keys: [k1.jwk, k2.jwk] })),
    },
    lookup: async () => null,
    now: () => clock.t,
  });
  /** `waitUntil` of a request: records what it is handed. */
  const ctx = () => {
    const handed: Promise<unknown>[] = [];
    return { handed, waitUntil: (p: Promise<unknown>) => void handed.push(p) };
  };
  return { v, clock, calls, ctx };
}

/** Fetches settled by hand, in any order: `fetches[i]` is the i-th `jwks.fetch()`. */
function manualFetch() {
  const fetches: { resolve: (s: JSONWebKeySet) => void; reject: (e: Error) => void }[] = [];
  const impl = () => new Promise<JSONWebKeySet>((resolve, reject) => void fetches.push({ resolve, reject }));
  return { fetches, impl };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("JWKS refresh after the TTL", () => {
  it("with waitUntil: one refresh after the TTL, handed to waitUntil; none again until the next TTL", async () => {
    const { v, clock, calls, ctx } = setup();
    const token = await k1.sign("ana");
    expect((await v.verify(token))?.subject).toBe("ana");
    expect(calls.fetch).toBe(0); // the deploy-time keys: no fetch at all

    clock.t += TTL + 1;
    const first = ctx();
    // Concurrent requests while the refresh runs: still one fetch, handed to the first request's waitUntil only.
    const others = [ctx(), ctx(), ctx()];
    const results = await Promise.all([v.verify(token, { waitUntil: first.waitUntil }), ...others.map((c) => v.verify(token, { waitUntil: c.waitUntil }))]);
    expect(results.map((r) => r?.subject)).toEqual(["ana", "ana", "ana", "ana"]); // stale keys keep verifying meanwhile
    expect(calls.fetch).toBe(1);
    expect(first.handed).toHaveLength(1);
    expect(others.every((c) => c.handed.length === 0)).toBe(true);
    await Promise.all(first.handed);
    expect(v.jwks()?.keys.map((k) => k.kid)).toEqual(["k1", "k2"]);

    // Fresh again: requests every 10 s for the rest of the TTL fetch nothing.
    for (let i = 0; i < 80; i++) {
      clock.t += 10_000;
      const c = ctx();
      expect((await v.verify(token, { waitUntil: c.waitUntil }))?.subject).toBe("ana");
      expect(c.handed).toHaveLength(0);
    }
    expect(calls.fetch).toBe(1);

    // The next TTL: one more.
    clock.t += TTL;
    const next = ctx();
    await v.verify(token, { waitUntil: next.waitUntil });
    expect(next.handed).toHaveLength(1);
    await Promise.all(next.handed);
    expect(calls.fetch).toBe(2);
  });

  it("without waitUntil: stale keys keep verifying and the Auth DO is never called (a request every 10 s, for an hour)", async () => {
    const { v, clock, calls } = setup();
    const token = await k1.sign("bia");
    clock.t += TTL + 1;
    for (let i = 0; i < 360; i++) {
      expect((await v.verify(token))?.subject).toBe("bia");
      clock.t += 10_000;
    }
    expect(calls.fetch).toBe(0);
  });

  it("an unknown kid still fetches on demand (with or without waitUntil), within the cooldown", async () => {
    const { v, clock, calls } = setup();
    // Stale too: the fetch k2 needs runs as the TTL refresh (in the request, without waitUntil), which does not
    // count toward the unknown-kid cooldown.
    clock.t += TTL + 1;
    const token = await k2.sign("caio");
    expect((await v.verify(token))?.subject).toBe("caio");
    expect(calls.fetch).toBe(1);
    expect(v.jwks()?.keys.map((k) => k.kid)).toEqual(["k1", "k2"]);

    // A kid nobody publishes: one fetch, then refused without fetching until the cooldown passes.
    const ghost = await key("ghost");
    const forged = await ghost.sign("x");
    // The set is fresh now and no unknown-kid fetch ran yet: this one fetches (and starts the cooldown).
    expect(await v.verify(forged)).toBeNull();
    expect(calls.fetch).toBe(2);
    expect(await v.verify(forged)).toBeNull();
    expect(calls.fetch).toBe(2);
    clock.t += COOLDOWN + 1;
    expect(await v.verify(forged)).toBeNull();
    expect(calls.fetch).toBe(3);
  });

  it("a failed background refresh is retried after the cooldown, not by every request", async () => {
    const { v, clock, calls, ctx } = setup(() => Promise.reject(new Error("Auth DO unavailable")));
    const token = await k1.sign("davi");
    clock.t += TTL + 1;
    for (let i = 0; i < 10; i++) {
      const c = ctx();
      expect((await v.verify(token, { waitUntil: c.waitUntil }))?.subject).toBe("davi");
      await Promise.all(c.handed); // settles (the rejection is caught): nothing left pending
      clock.t += 2_000;
    }
    expect(calls.fetch).toBe(1);
    clock.t += COOLDOWN;
    const c = ctx();
    await v.verify(token, { waitUntil: c.waitUntil });
    expect(c.handed).toHaveLength(1);
    expect(calls.fetch).toBe(2);
  });

  it("a refresh that never settles (cut short) does not leave a pending state that refetches every 10 s", async () => {
    const { v, clock, calls, ctx } = setup(() => new Promise<JSONWebKeySet>(() => undefined));
    const token = await k1.sign("eva");
    clock.t += TTL + 1;
    await v.verify(token, { waitUntil: ctx().waitUntil });
    expect(calls.fetch).toBe(1);
    // Past the 10 s after which the lost fetch no longer blocks new ones, but inside the cooldown: no new fetch.
    for (let i = 0; i < 5; i++) {
      clock.t += 5_000;
      expect((await v.verify(token, { waitUntil: ctx().waitUntil }))?.subject).toBe("eva");
    }
    expect(calls.fetch).toBe(1);
    clock.t += COOLDOWN;
    await v.verify(token, { waitUntil: ctx().waitUntil });
    expect(calls.fetch).toBe(2);
  });

  it("without waitUntil, a stale set with an unknown kid refreshes in the request, at most once per cooldown; while it fails, the kid could not be checked (#424)", async () => {
    const { v, clock, calls } = setup(() => Promise.reject(new Error("Auth DO unavailable")));
    clock.t += TTL + 1;
    const token = await k2.sign("gil");
    for (let i = 0; i < 10; i++) {
      await expect(v.verify(token)).rejects.toMatchObject({ code: "AuthUnavailable" });
      clock.t += 1_000;
    }
    // The failed TTL refresh (1) and one unknown-kid fetch (2); then both wait for their cooldown.
    expect(calls.fetch).toBe(2);
  });

  it("a waitUntil that throws (context gone) does not fail the verify", async () => {
    const { v, clock, calls } = setup();
    const token = await k1.sign("fred");
    clock.t += TTL + 1;
    const waitUntil = () => {
      throw new Error("waitUntil() called after the response");
    };
    expect((await v.verify(token, { waitUntil }))?.subject).toBe("fred");
    expect(calls.fetch).toBe(1);
  });
});

describe("JWKS fetches in flight", () => {
  it("only the newest fetch publishes: an older one in flight across reset() (same millisecond) resolving last is dropped", async () => {
    const m = manualFetch();
    const { v, calls, ctx } = setup(m.impl, null);
    // Fetch A: the first verify (no keys yet).
    const a = v.verify(await k1.sign("hana"), { waitUntil: ctx().waitUntil });
    expect(calls.fetch).toBe(1);
    v.reset(); // the clock does not move: B starts at A's timestamp
    // Fetch B: after the reset A no longer holds the slot.
    const b = v.verify(await k2.sign("hana"), { waitUntil: ctx().waitUntil });
    expect(calls.fetch).toBe(2);
    m.fetches[1]!.resolve({ keys: [k2.jwk] });
    expect((await b)?.subject).toBe("hana");
    // A resolves last, with the older set: not published.
    m.fetches[0]!.resolve({ keys: [k1.jwk] });
    expect(await a).toBeNull();
    expect(v.jwks()?.keys.map((k) => k.kid)).toEqual(["k2"]);
  });

  it("a superseded fetch settling first neither publishes nor frees the slot of the newer one", async () => {
    const m = manualFetch();
    const { v, calls } = setup(m.impl);
    const pa = v.publicJwks(); // A (not fetched yet: fetches)
    v.reset({ keys: [k1.jwk] });
    const pb = v.publicJwks(); // B, same millisecond
    expect(calls.fetch).toBe(2);
    m.fetches[0]!.resolve({ keys: [k1.jwk] });
    expect(await pa).toBeNull(); // dropped: nothing fetched since the reset
    // B still holds the slot: another refresh joins it instead of fetching.
    const pc = v.publicJwks();
    expect(calls.fetch).toBe(2);
    m.fetches[1]!.resolve({ keys: [k1.jwk, k2.jwk] });
    expect((await pb)?.keys.map((k) => k.kid)).toEqual(["k1", "k2"]);
    expect((await pc)?.keys.map((k) => k.kid)).toEqual(["k1", "k2"]);
  });

  it("an unknown kid awaiting a TTL refresh that fails fetches again itself (the cooldown allowing)", async () => {
    const m = manualFetch();
    const { v, clock, calls, ctx } = setup(m.impl);
    clock.t += TTL + 1;
    const bg = ctx();
    expect((await v.verify(await k1.sign("ines"), { waitUntil: bg.waitUntil }))?.subject).toBe("ines");
    expect(calls.fetch).toBe(1); // the TTL refresh, in the background
    const pending = v.verify(await k2.sign("ines"));
    await tick();
    m.fetches[0]!.reject(new Error("Auth DO unavailable"));
    await vi.waitFor(() => expect(calls.fetch).toBe(2)); // its own (cooled) fetch
    m.fetches[1]!.resolve({ keys: [k1.jwk, k2.jwk] });
    expect((await pending)?.subject).toBe("ines");
    // Within the cooldown now: another unknown kid is refused without fetching.
    expect(await v.verify(await (await key("ghost")).sign("x"))).toBeNull();
    expect(calls.fetch).toBe(2);
  });

  it("a request joining another's fetch never awaits its promise: it resumes on its own timer, after the starter", async () => {
    const m = manualFetch();
    const { v, calls, ctx } = setup(m.impl, null);
    const order: string[] = [];
    const [ta, tb] = [await k1.sign("kai"), await k1.sign("kai")];
    // B's polling timer only runs when advanced: B cannot resume early however slow A's verification is.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // A starts the fetch (no keys yet); B, concurrent, joins it.
      const a = v.verify(ta, { waitUntil: ctx().waitUntil }).then((r) => (order.push("a"), r));
      const b = v.verify(tb, { waitUntil: ctx().waitUntil }).then((r) => (order.push("b"), r));
      expect(calls.fetch).toBe(1);
      m.fetches[0]!.resolve({ keys: [k1.jwk] });
      // A's continuation runs; B's does not (it would have, had it awaited A's promise: in workerd, inside A's I/O
      // context). B looks again on its own timer.
      expect((await a)?.subject).toBe("kai");
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(["a"]);
      await vi.advanceTimersByTimeAsync(10);
      expect((await b)?.subject).toBe("kai");
      expect(order).toEqual(["a", "b"]);
      expect(calls.fetch).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the first fetch (no keys at all) is handed to waitUntil too, so it outlives the request", async () => {
    const m = manualFetch();
    const { v, calls, ctx } = setup(m.impl, null);
    const c = ctx();
    const r = v.verify(await k1.sign("joao"), { waitUntil: c.waitUntil });
    expect(calls.fetch).toBe(1);
    expect(c.handed).toHaveLength(1);
    m.fetches[0]!.resolve({ keys: [k1.jwk] });
    expect((await r)?.subject).toBe("joao");
    await Promise.all(c.handed);
  });
});

describe("could not check vs invalid (#424)", () => {
  it("an unknown kid: invalid when the refresh answered without it, could not check while the refresh fails (and within its cooldown)", async () => {
    let mode: "answer" | "fail" | "rotated" = "answer";
    const { v, clock, calls } = setup(() => (mode === "fail" ? Promise.reject(new Error("Auth DO unavailable")) : Promise.resolve({ keys: mode === "rotated" ? [k1.jwk, k2.jwk] : [k1.jwk] })));
    const token = await k2.sign("kai");
    // The refresh answers, without k2: unknown, so invalid (null). Within its cooldown too, with no new fetch.
    expect(await v.verify(token)).toBeNull();
    expect(calls.fetch).toBe(1);
    clock.t += 1_000;
    expect(await v.verify(token)).toBeNull();
    expect(calls.fetch).toBe(1);
    // Past the cooldown the refresh fails: the kid could not be looked up. Within that one's cooldown, the same.
    mode = "fail";
    clock.t += COOLDOWN;
    await expect(v.verify(token)).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(calls.fetch).toBe(2);
    clock.t += 1_000;
    await expect(v.verify(token)).rejects.toMatchObject({ code: "AuthUnavailable" });
    expect(calls.fetch).toBe(2);
    // A held key's token keeps verifying through the outage, and a forged one stays invalid.
    expect((await v.verify(await k1.sign("kai")))?.subject).toBe("kai");
    const [h, p] = (await k1.sign("kai")).split(".");
    expect(await v.verify(`${h}.${p}.${"A".repeat(86)}`)).toBeNull();
    // The refresh answers again, now with k2: valid.
    mode = "rotated";
    clock.t += COOLDOWN;
    expect((await v.verify(token))?.subject).toBe("kai");
    expect(calls.fetch).toBe(3);
  });

  it("a token outside visible ASCII (a newline, a NUL, a space) is invalid before any lookup or fetch", async () => {
    let lookups = 0;
    const v = createVerifier({ jwks: { fetch: async () => ({ keys: [] }) }, lookup: async () => (lookups++, null) });
    for (const t of ["a\nb", "a\u0000b", "a b", "a\rb", "aĀb", "x".repeat(32) + "\n"]) expect(await v.verifyDetailed(t)).toBeNull();
    expect(lookups).toBe(0);
    expect(v.stats().jwksFetches).toBe(0);
    // A visible-ASCII opaque token is looked up as before.
    expect(await v.verifyDetailed("x".repeat(32))).toBeNull();
    expect(lookups).toBe(1);
  });
});

describe("made-up kids hold the unknown-kid cooldown (#428)", () => {
  const ISSUER = "https://app.test";
  /** An issuer whose clock is the verifier's: `issue` signs as it does now, `forge` as anyone can. */
  function world() {
    const published = [k1.jwk];
    const clock = { t: 1_700_000_000_000 };
    const calls = { fetch: 0 };
    /** Set: the next fetch reads the keys now, and answers when it resolves. */
    let slow: Promise<void> | null = null;
    const v = createVerifier({
      issuer: ISSUER,
      audience: ISSUER,
      jwks: {
        static: { keys: [k1.jwk] },
        fetch: async () => {
          calls.fetch++;
          const keys = [...published];
          await slow;
          return { keys };
        },
      },
      lookup: async () => null,
      now: () => clock.t,
    });
    const issue = (k: Key, over: { iss?: string; aud?: string; exp?: number } = {}) => k.sign("ana", { iss: ISSUER, aud: ISSUER, iat: Math.floor(clock.t / 1000), ...over });
    return { v, clock, calls, published, issue, forge: async () => issue({ ...k2, sign: (await key(`made-up-${Math.random()}`)).sign }), hold: (p: Promise<void> | null) => void (slow = p) };
  }
  const outcome = (p: Promise<{ subject: string } | null>) =>
    p.then(
      (i) => i?.subject ?? null,
      (e: { code?: string; unreported?: boolean }) => (e.unreported ? e.code : e),
    );
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => void (logged = vi.spyOn(console, "error").mockImplementation(() => undefined)));
  afterEach(() => logged.mockRestore());

  it("a key rotated in during the cooldown is never answered invalid: could not check, then valid from the next fetch on, one fetch per cooldown", async () => {
    const w = world();
    expect(await outcome(w.v.verify(await w.forge()))).toBeNull(); // its own fetch, from after it: invalid
    expect(w.calls.fetch).toBe(1);
    w.clock.t += 10_000;
    w.published.push(k2.jwk);
    const token = await w.issue(k2);
    const seen: unknown[] = [];
    // 60 s of made-up kids, one before each request of the person whose key is new.
    for (let i = 0; i < 60; i++) {
      await outcome(w.v.verify(await w.forge()));
      seen.push(await outcome(w.v.verify(token)));
      w.clock.t += 1_000;
    }
    expect(seen).toEqual(seen.map((_, i) => (i < 20 ? "AuthUnavailable" : "ana")));
    expect(w.calls.fetch).toBe(3);
    // Said once per cooldown, not once per token.
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("a token of a key that is gone stays invalid under the same attack: its client gets another one", async () => {
    const w = world();
    const old = await w.issue(k2);
    w.clock.t += 10_000;
    for (let i = 0; i < 40; i++) {
      await outcome(w.v.verify(await w.forge()));
      expect(await outcome(w.v.verify(old)), `after ${i} s`).toBeNull();
      w.clock.t += 1_000;
    }
    expect(w.calls.fetch).toBe(2);
  });

  it("a token that joins a fetch from before it was issued: could not check, not invalid", async () => {
    const w = world();
    let answer!: () => void;
    w.hold(new Promise((r) => (answer = r)));
    const forged = w.v.verify(await w.forge());
    await vi.waitFor(() => expect(w.calls.fetch).toBe(1)); // the keys are read, without k2
    w.clock.t += 500;
    w.published.push(k2.jwk);
    const joined = outcome(w.v.verify(await w.issue(k2)));
    await tick();
    answer();
    expect(await outcome(forged)).toBeNull();
    expect(await joined).toBe("AuthUnavailable");
    expect(w.calls.fetch).toBe(1);
  });

  it("a JWT that no key could make valid here (another issuer's or audience's, an expired one) is invalid with no fetch, also within the cooldown", async () => {
    const w = world();
    const others = [await w.issue(k2, { iss: "https://accounts.example" }), await w.issue(k2, { aud: "https://other.test" }), await w.issue(k2, { exp: Math.floor(Date.now() / 1000) - 1 })];
    for (const t of others) expect(await outcome(w.v.verify(t))).toBeNull();
    expect(w.calls.fetch).toBe(0);
    await outcome(w.v.verify(await w.forge()));
    w.clock.t += 10_000;
    for (const t of others) expect(await outcome(w.v.verify(t))).toBeNull();
    expect(w.calls.fetch).toBe(1);
  });
});

describe("a fetch for an unknown kid belongs to the request that started it", () => {
  it("handed to `waitUntil`: a request that ends early does not cut it short, and the next one has the new key", async () => {
    // As workerd: what a request started goes on after it only if it was handed to `waitUntil`.
    const { fetches, impl } = manualFetch();
    const { v, ctx } = setup(impl);
    const { waitUntil, handed } = ctx();
    const ended = v.verify(await k2.sign("eve"), { waitUntil });
    await vi.waitFor(() => expect(fetches).toHaveLength(1));
    expect(handed).toHaveLength(1);
    fetches[0]!.resolve({ keys: [k1.jwk, k2.jwk] });
    await handed[0];
    await ended;
    expect((await v.verify(await k2.sign("ana"), ctx()))?.subject).toBe("ana");
    expect(fetches).toHaveLength(1);
  });
});

describe("verify.ts", () => {
  it("always decodes the cookie cache with Better Auth (a caller's readCookieCache is not taken)", async () => {
    let called = false;
    const v = createBetterAuthVerifier({
      jwks: { fetch: async () => ({ keys: [] }) },
      cookie: { secret: "s".repeat(32), prefix: "app", strategy: "compact" },
      lookup: async () => null,
      // Not in its type: a plain config object passed through as is.
      ...({ readCookieCache: async () => ((called = true), { session: { id: "s", userId: "u", expiresAt: Date.now() + 60_000 }, user: { id: "u" } }) } as object),
    });
    expect(await v.verifyRequest(new Request("https://x", { headers: { cookie: "app.session_data=forged" } }))).toBeNull();
    expect(called).toBe(false);
  });
});
