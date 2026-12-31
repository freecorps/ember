// A token source that is rate limited (a 429 of an auth endpoint, #289) says when to ask again: the client waits that long,
// whatever wants a token meanwhile, and nobody is signed out.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmberError, isRateLimited, rateLimited, unsafeRef, watchAuth, type ConnectivityEvent, type EmberClientOptions } from "../src/index.ts";
import type { FakeServerOptions } from "../src/testing.ts";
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
// (`jti`: a renewal, as far as access goes. Any other claim that differs makes a token of other rights, which every socket gets at once.)
const mint = (sub: string, seconds = 300) => `h.${btoa(JSON.stringify({ sub, jti: ++minted, exp: Math.floor(Date.now() / S) + seconds })).replace(/=+$/, "")}.s`;
const refusal = (headers: Record<string, string>) => rateLimited(new Response("{}", { status: 429, headers }), "Too many requests. Please try again later.");

describe("rateLimited", () => {
  it("reads the wait from X-Retry-After, else Retry-After (seconds or a date)", () => {
    const wait = (h: Record<string, string>) => refusal(h).data;
    expect(wait({ "x-retry-after": "7", "retry-after": "9" })).toEqual({ retryAfterMs: 7 * S });
    expect(wait({ "retry-after": "9" })).toEqual({ retryAfterMs: 9 * S });
    expect(wait({ "retry-after": new Date(START + 20 * S).toUTCString() })).toEqual({ retryAfterMs: 20 * S });
    expect(wait({ "retry-after": new Date(START - 20 * S).toUTCString() })).toEqual({ retryAfterMs: 0 });
    expect(wait({ "retry-after": "soon" })).toEqual({});
    // One that says nothing does not hide the other.
    for (const bad of ["soon", "", "-5", "try 5", "Infinity"]) expect(wait({ "x-retry-after": bad, "retry-after": "2" }), bad).toEqual({ retryAfterMs: 2 * S });
    expect(wait({})).toEqual({});
  });

  it("isRateLimited tells it from other errors, and from an app's own RateLimited", () => {
    expect(refusal({})).toMatchObject({ code: "RateLimited", kind: "system", message: "Too many requests. Please try again later." });
    expect(isRateLimited(refusal({}))).toBe(true);
    expect(isRateLimited(Object.assign(new Error("another copy"), { code: "RateLimited" }))).toBe(true);
    expect(isRateLimited(new EmberError("RateLimited", "the component's", { name: "send", retryAfter: 5 }, { kind: "app" }))).toBe(false);
    expect(isRateLimited(new EmberError("auth_failed", "x"))).toBe(false);
    expect(isRateLimited(null)).toBe(false);
    // As the React Native client says it, whose `code` is the server's.
    expect(isRateLimited(Object.assign(new Error("later"), { code: "HTTP_429", rateLimited: true }))).toBe(true);
    expect(isRateLimited(Object.assign(new Error("no"), { code: "HTTP_403", rateLimited: false }))).toBe(false);
  });
});

/** A client whose source answers what `answer` does now; `asked`: when it was called, in seconds from the start. */
function start(answer: () => string | null | Promise<string | null>, opts: Partial<EmberClientOptions> = {}, on: FakeServerOptions = {}) {
  const server = messagesServer({ ...on, verify: (t) => (claims(t).exp * S <= Date.now() ? null : { subject: claims(t).sub, exp: claims(t).exp }) });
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

  describe("a source that keeps its token (#289): the revoked one is not taken from it again", () => {
    /** `asks`: when the source was called, in seconds, and whether for a fresh token. It answers `reply` when there is one. */
    function keeping() {
      const revoked = new Set<string>();
      const k = { asks: [] as [number, boolean][], kept: "", reply: undefined as (() => Promise<never>) | undefined, tell: undefined as unknown as (e: ConnectivityEvent) => void };
      const auth: EmberClientOptions["auth"] = async (o) => {
        k.asks.push([Math.round((Date.now() - START) / S), o?.fresh === true]);
        if (k.reply) return k.reply();
        if (o?.fresh || !k.kept) k.kept = mint("ana", 900);
        return k.kept;
      };
      const s = start(() => null, { auth, connectivity: { subscribe: (emit) => ((k.tell = emit), () => {}) } }, { revoked: (t) => revoked.has(t) });
      return Object.assign(k, { s, revoke: () => void revoked.add(k.kept) });
    }

    it("whoever asks first after the wait asks afresh, once", async () => {
      const k = keeping();
      k.s.open();
      await pass(S);
      k.asks.length = 0;
      k.revoke();
      k.reply = async () => limited(70)();
      k.s.server.revokeSockets();
      await pass(5 * S);
      // Hidden, the client's own retry waits for the screen. A subscription in another shard asks before it.
      k.tell("background");
      k.reply = undefined;
      await pass(70 * S);
      expect(k.asks).toEqual([[1, true]]);
      let there: unknown;
      k.s.c.subscribe(me, {}, { shard: "org:other" }, (x) => (there = x.value));
      await pass(S);
      expect([k.asks.length, k.asks[1]![1], there, k.s.value]).toEqual([2, true, "ana", "ana"]);
      // The renewal after it is a plain one again.
      k.tell("foreground");
      await pass(880 * S);
      expect(k.asks.slice(2).map(([, fresh]) => fresh)).not.toContain(true);
      k.s.c.close();
    });

    it("also when it was a plain question that got the 429, and the token was revoked in the wait", async () => {
      const k = keeping();
      k.s.open();
      await pass(S);
      k.asks.length = 0;
      k.reply = async () => limited(70)();
      k.s.server.dropAll();
      await pass(S);
      k.revoke();
      k.s.server.revokeSockets();
      await pass(66 * S);
      k.reply = undefined;
      await pass(5 * S);
      expect(k.asks).toEqual([[1, false], [71, true]]);
      expect(k.s.value).toBe("ana");
      k.s.c.close();
    });

    it("also of two questions under way, whichever is refused first and for longer", async () => {
      for (const order of [["fresh", "plain"], ["plain", "fresh"]] as const) {
        const k = keeping();
        await k.s.c.query(me, {});
        k.asks.length = 0;
        const refuse: Array<(e: Error) => void> = [];
        k.reply = () => new Promise<never>((_, no) => refuse.push(no));
        k.s.open(); // a plain one
        await pass(S);
        k.revoke();
        void k.s.c.query(me, {}).catch(() => {}); // refused as revoked: a fresh one
        await pass(S);
        expect(k.asks.map(([, fresh]) => fresh)).toEqual([false, true]);
        k.reply = undefined;
        for (const kind of order) {
          refuse[kind === "plain" ? 0 : 1]!(refusal({ "x-retry-after": kind === "plain" ? "60" : "20" }));
          await pass(1);
        }
        await pass(65 * S);
        expect([k.asks.length, k.asks[2]?.[1], k.s.value]).toEqual([3, true, "ana"]);
        k.s.c.close();
        vi.setSystemTime(START);
      }
    });
  });

  describe("a 429 without a time, for a revoked token (#1167)", () => {
    /** Revoked at 1 s. The source answers `reply` to every question from then on. */
    async function revoked(reply: () => string | null) {
      let bad = "";
      const asks: [number, boolean][] = [];
      const first = mint("ana", 900);
      let answer = (): string | null => first;
      const s = start(() => null, { auth: async (o) => (asks.push([(Date.now() - START) / S, o?.fresh === true]), answer()) }, { revoked: (t) => t === bad });
      s.open();
      await pass(S);
      asks.length = 0;
      answer = reply;
      bad = first;
      s.server.revokeSockets();
      return Object.assign(s, { asks, now: (f: () => string | null) => void (answer = f) });
    }
    const untimed = (): never => {
      throw refusal({});
    };

    it.each<[string, () => string | null, unknown, string]>([
      ["a new token", () => mint("ana", 900), "ana", "authenticated"],
      ["no token", () => null, null, "unauthenticated"],
    ])("lasting longer than a socket's seven tries: asked on, afresh, every 30 s, until it says %s", async (_, then, value, status) => {
      const s = await revoked(untimed);
      await pass(400 * S);
      const at = s.asks.map(([t]) => t);
      expect(s.asks.every(([, fresh]) => fresh)).toBe(true);
      // No more in the first minute than the tries of the socket, and then at the pace of the last wait.
      expect(at.filter((t) => t <= 64).length).toBeLessThanOrEqual(8);
      const later = at.filter((t) => t > 64);
      expect(later.length).toBeGreaterThanOrEqual(10);
      expect(Math.min(...later.slice(1).map((t, i) => t - later[i]!))).toBeGreaterThanOrEqual(30);
      s.now(then);
      await pass(31 * S);
      expect([s.value, s.auth.getSnapshot().status]).toEqual([value, status]);
      const n = s.asks.length;
      await pass(300 * S);
      expect(s.asks.length).toBe(n);
      s.c.close();
    });

    it("an outage between the 429s does not end the asking", async () => {
      let n = 0;
      const s = await revoked(() => {
        throw n++ % 2 ? new Error("503") : refusal({});
      });
      await pass(400 * S);
      expect(s.asks.filter(([t, fresh]) => fresh && t > 64).length).toBeGreaterThanOrEqual(10);
      s.now(() => mint("ana", 900));
      await pass(31 * S);
      expect([s.value, s.auth.getSnapshot().status]).toEqual(["ana", "authenticated"]);
      s.c.close();
    });

    const kinds: [string, (c: ReturnType<typeof makeClient>) => Promise<unknown>][] = [
      ["queries", (c) => c.query(me, {}, { transport: "http" })],
      ["actions", (c) => c.action(unsafeRef<"action">("messages:act"), {})],
      ["mutations", (c) => c.mutation(unsafeRef<"mutation">("messages:send"), { channel: "a", body: "hi" })],
    ];
    it.each(kinds)("%s in the wait: one may ask the source, the others do not reach it", async (_, call) => {
      const s = await revoked(untimed);
      await pass(100 * S);
      const n = s.asks.length;
      for (let i = 0; i < 60; i++) {
        void call(s.c).catch(() => undefined);
        await pass(S);
      }
      // (A wait of 30 s: the client's own question, and that of one call.)
      expect([s.asks.length - n >= 3, s.asks.length - n <= 5]).toEqual([true, true]);
      s.c.close();
    });

    it.each(kinds)("%s right after the limit is over do not wait for the client's next question", async (_, call) => {
      // Moments all over a wait of 15 s and one of 30 s, before and after the socket gave up.
      for (const over of [18, 30.5, 70, 90, 100, 119]) {
        const s = await revoked(untimed);
        await pass(over * S);
        s.now(() => mint("ana", 900));
        const said = call(s.c).then(() => "ok", (e: EmberError) => e.code);
        await pass(32 * S);
        // (The fake server knows no such action: it was reached, signed in.)
        expect([over, ["ok", "not_found"].includes(await said) || (await said), s.value]).toEqual([over, true, "ana"]);
        s.c.close();
        vi.setSystemTime(START);
      }
    });

    it("an answer to a call in the wait ends it: the source is not asked once more when it would have been over", async () => {
      const s = await revoked(untimed);
      await pass(100 * S);
      s.now(() => mint("ana", 900));
      const n = s.asks.length;
      expect(await s.c.query(me, {}, { transport: "http" })).toBe("ana");
      await pass(100 * S);
      expect(s.asks.length - n).toBe(1);
      s.c.close();
    });

    it("once, after a wait that had a time", async () => {
      let n = 0;
      const s = await revoked(() => (++n === 1 ? limited(70)() : n === 2 ? untimed() : mint("ana", 900)));
      await pass(80 * S);
      expect([s.asks.length, s.asks.at(-1)![1], s.value, s.auth.getSnapshot().status]).toEqual([3, true, "ana", "authenticated"]);
      s.c.close();
    });
  });

  describe("another token that comes during the wait ends the need for a fresh one (#1167)", () => {
    /**
     * A plain question is under way (a renewal, or a socket of another shard) as the token is revoked and a fresh one, asked
     * by the open socket or by a call over HTTP, fails: a 429 of 60 s, one without a time, or an outage. `first`: which of
     * the two is answered first.
     */
    // (A call over HTTP waits for a renewal under way: it asks for no fresh one beside it.)
    const pairs = [{ plain: "renewal", asker: "socket" }, { plain: "socket", asker: "socket" }, { plain: "socket", asker: "http" }] as const;
    const cases = pairs.flatMap((p) => (["429", "token"] as const).map((first) => ({ ...p, first })));
    async function race(plain: "renewal" | "socket", asker: "socket" | "http", first: "429" | "token", failure: Error, slowCall = false) {
      const asks: boolean[] = [];
      const held: Array<{ give: (t: string) => void; refuse: (e: Error) => void }> = [];
      const old = mint("ana", 300);
      let bad = "";
      let release!: () => void;
      const released = new Promise<void>((r) => (release = r));
      let after: (() => string) | undefined = () => old;
      const s = start(
        () => null,
        {
          auth: (o) => {
            asks.push(o?.fresh === true);
            return after ? after() : new Promise((give, refuse) => held.push({ give, refuse }));
          },
          fetch: async (url, init) => {
            const res = await s.server.fetch(url, init);
            if (slowCall) await released;
            return res;
          },
        },
        { revoked: (t) => t === bad },
      );
      s.open();
      await pass(S);
      asks.length = 0;
      after = undefined;
      if (plain === "renewal") await pass(270 * S);
      else s.c.subscribe(me, {}, { shard: "org:other" }, () => {});
      await pass(10);
      bad = old;
      if (asker === "socket") s.server.revokeSockets(SHARD);
      const call = slowCall ? s.c.query(me, {}, { transport: "http" }).catch((e: EmberError) => e.code) : undefined;
      if (asker === "http") void s.c.query(me, {}, { transport: "http" }).catch(() => undefined);
      await pass(10);
      expect(asks).toEqual([false, true]);
      const good = mint("ana", 900);
      const answers = [() => held[1]!.refuse(failure), () => held[0]!.give(good)];
      for (const f of first === "429" ? answers : answers.reverse()) {
        f();
        await pass(10);
      }
      // From now on it is down.
      after = () => {
        throw new Error("503");
      };
      const token = () => s.server.open(SHARD)[0]!.sent.flatMap((m) => (m !== "ping" && (m.t === "hello" || m.t === "auth") ? [m.token] : [])).at(-1);
      return Object.assign(s, { asks, good, token, call, release });
    }

    it.each(cases)("plain: $plain, fresh: $asker, first the $first", async ({ plain, asker, first }) => {
      const s = await race(plain, asker, first, refusal({ "x-retry-after": "60" }));
      await pass(65 * S);
      // Who asked goes on with it, and what the source is asked after the wait is a plain question.
      if (asker === "socket") expect(s.token()).toBe(s.good);
      expect(s.asks.slice(2)).toEqual([false]);
      expect([s.value, s.auth.getSnapshot()]).toEqual(["ana", { status: "authenticated", refreshing: false }]);
      s.c.close();
    });

    it("a call over HTTP whose refusal arrives after it is sent again with it, and asks for none", async () => {
      const s = await race("socket", "socket", "429", refusal({ "x-retry-after": "60" }), true);
      s.release();
      expect(await s.call).toBe("ana");
      await pass(65 * S);
      expect(s.asks.slice(2)).toEqual([false]);
      s.c.close();
    });

    it.each([["a 429 without a time", () => refusal({})], ["an outage", () => new Error("503")]])("it came first, and the fresh question fails with %s: the socket takes it", async (_, failure) => {
      const s = await race("socket", "socket", "token", failure());
      await pass(200 * S);
      expect([s.token() === s.good, s.auth.getSnapshot()]).toEqual([true, { status: "authenticated", refreshing: false }]);
      expect(s.asks).toEqual([false, true]);
      s.c.close();
    });
  });

  it("a source that always gives the refused token: asked afresh as often as a revoked socket tries, no more", async () => {
    let fresh = 0;
    const token = mint("ana", 120);
    const s = start(() => null, { auth: async (o) => ((fresh += o?.fresh ? 1 : 0), token) }, { revoked: () => bad });
    let bad = false;
    s.open();
    await pass(S);
    expect(s.value).toBe("ana");
    bad = true;
    s.server.revokeSockets();
    await pass(3600 * S);
    expect(fresh).toBe(7);
    s.c.close();
  });

  it("a revoked token is asked for again after the wait also in a client that renews none ahead of time", async () => {
    let revoked = false;
    const s = start(() => mint("ana", 900), { refreshAuthBeforeExpiryMs: false }, { revoked: () => revoked });
    s.open();
    await pass(S);
    s.asked.length = 0;
    s.answer = limited(70);
    revoked = true;
    s.server.revokeSockets();
    // (Longer than a revoked socket goes on trying.)
    await pass(69 * S);
    expect(s.asked).toEqual([1]);
    s.answer = () => null;
    await pass(5 * S);
    expect([s.asked.length, s.auth.getSnapshot().status, s.value]).toEqual([2, "unauthenticated", null]);
    s.c.close();
  });

  it.each<number | false>([false, 30 * S])("a question that a hidden app owes goes with its source: the next person's is asked once (renewed ahead: %s)", async (ahead) => {
    let revoked = false;
    let tell!: (e: ConnectivityEvent) => void;
    const s = start(() => mint("ana", 900), { refreshAuthBeforeExpiryMs: ahead, connectivity: { subscribe: (emit) => ((tell = emit), () => {}) } }, { revoked: () => revoked });
    s.open();
    await pass(S);
    s.answer = limited(70);
    revoked = true;
    s.server.revokeSockets();
    await pass(5 * S);
    tell("background");
    await pass(70 * S);
    revoked = false;
    let asked = 0;
    s.c.setAuth(async () => (asked++, mint("bob", 900)));
    await pass(S);
    tell("foreground");
    await pass(5 * S);
    expect([asked, s.value]).toEqual([1, "bob"]);
    s.c.close();
  });

  it("a socket that waited with the source opens as soon as another one answers, not after its own backoff", async () => {
    const s = start(limited(600), { backoff: { initialMs: 20 * S, maxMs: 20 * S }, random: () => 1 });
    s.open();
    await pass(5 * S);
    s.c.setAuth(async () => mint("bob"));
    await pass(S);
    expect(s.value).toBe("bob");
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

  it("of two questions under way, the longest wait stands, whatever the other one fails with", async () => {
    for (const second of [() => new Error("no network"), () => refusal({ "x-retry-after": "5" })]) {
      const s = start(() => mint("ana"));
      s.open();
      await pass(S);
      s.asked.length = 0;
      let fail!: (e: Error) => void;
      s.answer = () => new Promise<never>((_, no) => (fail = no));
      await pass(270 * S);
      s.answer = limited(60);
      // A fresh one does not wait for the renewal that is held.
      s.server.revokeSockets();
      await pass(S);
      expect(s.asked).toHaveLength(2);
      fail(second());
      s.answer = () => mint("ana");
      await pass(57 * S);
      expect(s.asked).toHaveLength(2);
      await pass(5 * S);
      expect(s.asked).toHaveLength(3);
      expect(s.value).toBe("ana");
      s.c.close();
      vi.setSystemTime(START);
    }
  });

  it("with nothing that needs a token (`watchAuth` alone), it is asked again only once something does", async () => {
    const s = start(limited(10));
    await pass(60 * S);
    expect([s.asked, s.auth.getSnapshot().status]).toEqual([[0], "loading"]);
    s.answer = () => mint("ana");
    s.open();
    await pass(S);
    expect([s.asked.length > 1, s.value, s.auth.getSnapshot().status]).toEqual([true, "ana", "authenticated"]);
    s.c.close();
  });

  it("an application's own `RateLimited` is no wait of the source", async () => {
    const s = start(() => {
      throw new EmberError("RateLimited", "the component's", { retryAfterMs: 60 * S }, { kind: "app" });
    });
    s.open();
    await pass(S);
    s.answer = () => mint("ana");
    await pass(5 * S);
    expect(s.value).toBe("ana");
    s.c.close();
  });

  it("the wait that the Worker asked of a socket stands beside the source's: one socket until it is over", async () => {
    let tell!: (e: ConnectivityEvent) => void;
    const opened: number[] = [];
    const s = start(() => mint("ana", 40), { connectivity: { subscribe: (emit) => ((tell = emit), () => {}) }, refreshAuthBeforeExpiryMs: 30 * S });
    const Base = s.server.WebSocket;
    (s.c as unknown as { WS: unknown }).WS = class {
      constructor(url: string) {
        opened.push(Math.round((Date.now() - START) / S));
        return new Base(url);
      }
    };
    s.open();
    await pass(9 * S);
    s.answer = limited(50);
    const [ws] = s.server.open(SHARD);
    ws!.deliver(JSON.stringify({ t: "err", code: "shard_rate_limited", message: "later", retryAfterMs: 60 * S }));
    await pass(1);
    ws!.drop(1013, "shard_rate_limited");
    await pass(32 * S);
    // The token has ended, and the source is not to be asked: the socket waits for both.
    tell("background");
    tell("foreground");
    await pass(S);
    s.c.setAuth(async () => mint("ana"));
    await pass(24 * S);
    expect(opened).toEqual([0]);
    await pass(5 * S);
    expect(opened).toEqual([0, 69]);
    expect(s.value).toBe("ana");
    s.c.close();
  });

  it("a long wait: the sockets wait with the source, and a source that replaces it and fails at first does not leave them there", async () => {
    let sockets = 0;
    let tell!: (e: ConnectivityEvent) => void;
    const s = start(limited(3600), { connectivity: { subscribe: (emit) => ((tell = emit), () => {}) } });
    const Base = s.server.WebSocket;
    (s.c as unknown as { WS: unknown }).WS = class {
      constructor(url: string) {
        sockets++;
        return new Base(url);
      }
    };
    s.open();
    await pass(900 * S);
    // Back on the screen, or online: the wait goes on.
    for (const e of ["background", "foreground", "offline", "online"] as const) tell(e);
    await pass(900 * S);
    expect([s.asked.length, sockets <= 2, s.errors.length <= 2]).toEqual([1, true, true]);
    let up = false;
    s.c.setAuth(async () => {
      if (!up) throw new Error("no network");
      return mint("bob");
    });
    await pass(S);
    up = true;
    await pass(5 * S);
    expect(s.value).toBe("bob");
    s.c.close();
  });

  describe("a timer that wakes before the end of the wait (#1168)", () => {
    /** `during`: what happens 5 s into the wait. */
    const early: Array<{ why: string; wait: number; during?: () => void; ms?: number }> = [
      { why: "a header with a fraction", wait: 10.0005 },
      { why: "the clock set back by less than the wait", wait: 10, during: () => vi.setSystemTime(Date.now() - 3 * S) },
      { why: "timers that fire 1 ms early", wait: 10, ms: 1 },
    ];
    /** Timers of a second or more fire `ms` early. */
    const hasten = (ms = 0) => {
      const set = globalThis.setTimeout;
      globalThis.setTimeout = Object.assign((fn: () => void, delay = 0) => set(fn, delay >= S ? Math.trunc(delay) - ms : delay), set) as typeof setTimeout;
    };

    it.each(early)("$why: a renewal is asked for again, and a session that is gone ends", async ({ wait, during, ms }) => {
      hasten(ms);
      const s = start(() => mint("ana"));
      s.open();
      await pass(S);
      s.asked.length = 0;
      s.answer = limited(wait);
      await pass(274 * S);
      expect(s.asked).toEqual([270]);
      during?.();
      s.answer = () => null;
      await pass(10 * S);
      expect([s.asked.length, s.auth.getSnapshot().status, s.value]).toEqual([2, "unauthenticated", null]);
      s.c.close();
    });

    it.each(early)("$why: a socket that waits for the source does not open for nothing", async ({ wait, during, ms }) => {
      hasten(ms);
      const s = start(limited(wait), { backoff: { initialMs: 0, maxMs: 0 } });
      let sockets = 0;
      const Base = s.server.WebSocket;
      (s.c as unknown as { WS: unknown }).WS = class {
        constructor(url: string) {
          sockets++;
          return new Base(url);
        }
      };
      s.open();
      await pass(5 * S);
      during?.();
      s.answer = () => mint("ana");
      const errors = s.errors.length;
      await pass(10 * S);
      expect([s.asked.length, s.value, sockets, s.errors.length - errors]).toEqual([2, "ana", 2, 0]);
      s.c.close();
    });

    it("the clock set back as a hidden app owes the question: asked when the wait is over, not forgotten on the way back", async () => {
      let tell!: (e: ConnectivityEvent) => void;
      const s = start(() => mint("ana", 900), { connectivity: { subscribe: (emit) => ((tell = emit), () => {}) } });
      s.open();
      await pass(S);
      s.asked.length = 0;
      s.answer = limited(10);
      await pass(870 * S);
      tell("background");
      await pass(10 * S);
      vi.setSystemTime(Date.now() - 5 * S);
      s.answer = () => null;
      tell("foreground");
      await pass(S);
      expect(s.asked).toHaveLength(1);
      await pass(10 * S);
      expect([s.asked.length, s.auth.getSnapshot().status]).toEqual([2, "unauthenticated"]);
      s.c.close();
    });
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

  it("a wait that is over stays so when the clock is set back, whether the source was asked since or not", async () => {
    for (const back of [2000 * S, 12 * S]) {
      const s = start(limited(10));
      const asks = back === 12 * S;
      if (asks) s.open();
      await pass(5 * S);
      s.answer = () => mint("ana", 9000);
      await pass(10 * S);
      vi.setSystemTime(Date.now() - back);
      s.server.dropAll();
      const n = s.asked.length;
      if (!asks) s.open();
      await pass(S);
      // (Asked for real, not refused with the error of then.)
      expect([s.asked.length > n, s.value]).toEqual([true, "ana"]);
      s.c.close();
      vi.setSystemTime(START);
    }
  });
});
