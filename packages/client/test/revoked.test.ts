// #217 b4 (docs/design/auth-refresh.md §5.1): a refusal marked `revoked: true` makes the client ask its fetcher for a
// fresh token (`{ fresh: true }`) and retry: `authExpired`, a refused `auth`, a refused `hello` (the socket starts over
// with backoff 1, 2, 4, 8, 16, 32 s instead of running signed out), and HTTP calls (a fresh retry, then one more 2 s
// later). On simulated time: no real waits.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmberClient, EmberError, unsafeRef, watchAuth, type AuthTokenFetcher } from "../src/index.ts";
import { makeClient, messagesServer, SHARD } from "./helpers.ts";
import { settled, until, useRealTime, useSimulatedTime } from "./sim-time.ts";

const list = unsafeRef<"query">("messages:list");
const me = unsafeRef<"query">("users:me");
const send = unsafeRef<"mutation">("messages:send");

beforeEach(useSimulatedTime);
afterEach(useRealTime);

/** A fetcher handing out `user:ana` tokens numbered by call, recording whether each call asked for a fresh one. */
function fetcher() {
  const calls: Array<boolean | undefined> = [];
  let n = 0;
  const f = (o?: { fresh?: boolean }) => {
    calls.push(o?.fresh);
    return `user:ana:${4_000_000_000 + ++n}`;
  };
  return { f, calls, last: () => `user:ana:${4_000_000_000 + n}` };
}

describe("revoked refusals over the socket", () => {
  it("authExpired with `revoked` asks for a fresh token; a plain one does not (and calls the fetcher with no argument)", async () => {
    const server = messagesServer();
    const tok = fetcher();
    const c = makeClient(server, { auth: tok.f });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.includes("ana"));
    expect(tok.calls).toEqual([undefined]);
    server.expireAuth(SHARD);
    // (Revoked once the shard took the second: crossing its `auth`, the frame would be of the first.)
    await until(() => server.open(SHARD)[0]?.identity?.exp === 4_000_000_002);
    expect(tok.calls).toEqual([undefined, undefined]);
    server.revokeSockets(SHARD);
    await until(() => tok.calls.length === 3);
    expect(tok.calls).toEqual([undefined, undefined, true]);
    await until(() => server.open(SHARD)[0]?.identity?.exp === 4_000_000_003);
    c.close();
  });

  it("a refused `auth` is sent again with a fresh token, with backoff, until one is accepted", async () => {
    // The first two fresh tokens are still refused as revoked (a Worker snapshot older than the revocation).
    let refuseUpTo = 0;
    const server = messagesServer({ revoked: (t) => Number(t.split(":")[2]) <= refuseUpTo });
    const tok = fetcher();
    const c = makeClient(server, { auth: tok.f });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.includes("ana"));
    refuseUpTo = 4_000_000_003;
    const t0 = Date.now();
    server.revokeSockets(SHARD);
    await until(() => server.open(SHARD)[0]?.identity?.exp === 4_000_000_004, 10_000);
    // At once (refused), 1 s later (refused), then 2 s later: accepted.
    expect(tok.calls).toEqual([undefined, true, true, true]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3_000);
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(c.connectionState().connected).toBe(true);
    c.close();
  });

  it("a mutation and a subscription sent during the backoff wait for its fresh `auth`: applied once, no plain re-auth", async () => {
    // The immediate fresh token (#2) is still refused (the Auth DO minted it in the revocation's second): 1 s backoff.
    let refuseUpTo = 0;
    const server = messagesServer({ revoked: (t) => Number(t.split(":")[2]) <= refuseUpTo });
    const tok = fetcher();
    const c = makeClient(server, { auth: tok.f });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.includes("ana"));
    refuseUpTo = 4_000_000_002;
    const t0 = Date.now();
    server.revokeSockets(SHARD);
    const sock = server.open(SHARD)[0]!;
    const auths = () => sock.sent.filter((m) => (m as { t?: string }).t === "auth").length;
    await until(() => auths() === 1);
    await settled(new Promise((r) => setTimeout(r, 300)));
    // Inside the backoff: both are refused (`auth_expired`) and wait for the step 1 s after the refusal.
    const errors: unknown[] = [];
    const lists: unknown[] = [];
    c.subscribe(list, { channel: "a" }, {}, (s) => {
      if (s.error) errors.push(s.error);
      if (s.value !== undefined) lists.push(s.value);
    });
    const out = await settled(c.mutation(send, { channel: "a", body: "inside" }), 5_000);
    expect(out).toMatch(/^messages_/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
    await until(() => lists.some((v) => Array.isArray(v) && v.includes("inside")));
    expect(server.rows(SHARD, "messages").map((r) => r.body)).toEqual(["inside"]);
    expect(errors).toEqual([]);
    // Every fetch after the revocation was fresh: none plain.
    expect(tok.calls).toEqual([undefined, true, true]);
    expect(auths()).toBe(2);
    c.close();
  });

  it("a socket closed while a mutation waits on the backoff: the next socket sends it again, applied once, settled once", async () => {
    // Fresh token #2 is still refused (1 s backoff); the socket drops inside it; #3 gets through on the next socket.
    let refuseUpTo = 0;
    const server = messagesServer({ revoked: (t) => Number(t.split(":")[2]) <= refuseUpTo });
    const tok = fetcher();
    const c = makeClient(server, { auth: tok.f });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.includes("ana"));
    refuseUpTo = 4_000_000_002;
    server.revokeSockets(SHARD);
    const sock = server.open(SHARD)[0]!;
    await until(() => sock.sent.some((m) => (m as { t?: string }).t === "auth"));
    await settled(new Promise((r) => setTimeout(r, 300)));
    const outcomes: unknown[] = [];
    const m = c.mutation(send, { channel: "a", body: "inside" }).then(
      (v) => void outcomes.push(v),
      (e: unknown) => void outcomes.push(e),
    );
    await until(() => sock.sent.some((x) => (x as { t?: string }).t === "mut"));
    await settled(new Promise((r) => setTimeout(r, 100)));
    server.dropAll(SHARD);
    await settled(m, 10_000);
    await settled(new Promise((r) => setTimeout(r, 2_000)));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatch(/^messages_/);
    expect(server.rows(SHARD, "messages").map((r) => r.body)).toEqual(["inside"]);
    c.close();
  });

  it("a fetcher that hands back the token just refused (it ignores `fresh`) is still retried along the backoff", async () => {
    let revoked: string | null = null;
    const server = messagesServer({ revoked: (t) => t === revoked });
    const at: number[] = [];
    let n = 1;
    const c = makeClient(server, {
      auth: () => {
        at.push(Date.now());
        return `user:ana:${4_000_000_000 + n}`;
      },
    });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.includes("ana"));
    const t0 = Date.now();
    at.length = 0;
    revoked = "user:ana:4000000001";
    server.revokeSockets(SHARD);
    // The cache keeps answering the same token for 4 s, then a new one.
    await until(() => at.length >= 3, 10_000);
    n = 2;
    await until(() => server.open(SHARD)[0]?.identity?.exp === 4_000_000_002, 10_000);
    const gaps = at.map((x) => Math.round((x - t0) / 1000));
    // At once, 1 s, 2 s after that, 4 s after that: every step taken without a refusal to drive it.
    expect(gaps.slice(0, 4)).toEqual([0, 1, 3, 7]);
    c.close();
  });

  it("a plain refresh overtaken by the revocation's fresh one never sends its older token after it", async () => {
    let refuseUpTo = 0;
    const server = messagesServer({ revoked: (t) => Number(t.split(":")[2]) <= refuseUpTo });
    let releasePlain: ((t: string) => void) | null = null;
    let plainNext = false;
    const c = makeClient(server, {
      auth: (o) => {
        if (o?.fresh) return "user:ana:4000000009";
        if (!plainNext) return "user:ana:4000000001";
        // The plain refresh hangs (a slow refresh endpoint) and then answers a token from before the revocation.
        return new Promise<string>((r) => (releasePlain = r));
      },
    });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.includes("ana"));
    const sock = server.open(SHARD)[0]!;
    const auths = () => sock.sent.filter((m) => (m as { t?: string }).t === "auth").map((m) => (m as { token?: string }).token);
    plainNext = true;
    server.expireAuth(SHARD);
    await until(() => releasePlain !== null);
    refuseUpTo = 4_000_000_008;
    server.revokeSockets(SHARD);
    await until(() => auths().length === 1);
    expect(auths()).toEqual(["user:ana:4000000009"]);
    releasePlain!("user:ana:4000000002");
    for (let i = 0; i < 5; i++) await settled(new Promise((r) => setTimeout(r, 10)));
    expect(auths()).toEqual(["user:ana:4000000009"]);
    expect(sock.identity?.exp).toBe(4_000_000_009);
    c.close();
  });

  it("the fake delivers nothing to a revoked socket until its fresh `auth` (as the runtime)", async () => {
    const server = messagesServer();
    let release: ((t: string) => void) | null = null;
    const c = makeClient(server, { auth: (o) => (o?.fresh ? new Promise<string>((r) => (release = r)) : "user:ana:4000000001") });
    const values: unknown[] = [];
    c.subscribe(list, { channel: "a" }, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.length === 1);
    server.revokeSockets(SHARD);
    await until(() => release !== null);
    const patches = () => server.open(SHARD)[0]!.received.filter((m) => m !== "pong" && m.t === "patch").length;
    const before = patches();
    server.mutateDirect(SHARD, "messages:send", { channel: "a", body: "while revoked" });
    for (let i = 0; i < 3; i++) await settled(new Promise((r) => setTimeout(r, 10)));
    expect(patches()).toBe(before);
    expect(values.at(-1)).toEqual([]);
    release!("user:ana:4000000002");
    await until(() => values.some((v) => Array.isArray(v) && v.includes("while revoked")));
    c.close();
  });

  it("a `hello` refused as revoked restarts the socket with a fresh token (1, 2, 4… s) instead of running signed out", async () => {
    let refuseUpTo = 4_000_000_003;
    const server = messagesServer({ revoked: (t) => Number(t.split(":")[2]) <= refuseUpTo });
    const tok = fetcher();
    const c = makeClient(server, { auth: tok.f });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    const t0 = Date.now();
    await until(() => values.includes("ana"), 10_000);
    // hello #1 refused → at once with a fresh token (#2, refused) → 1 s later (#3, refused) → 2 s later (#4).
    expect(tok.calls).toEqual([undefined, true, true, true]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3_000);
    // Never answered as signed out meanwhile.
    expect(values).toEqual(["ana"]);
    expect(server.open(SHARD)).toHaveLength(1);
    refuseUpTo = 0;
    c.close();
  });

  it("the socket backoff is 1, 2, 4, 8, 16, 32 s, then it gives up and runs signed out", async () => {
    const server = messagesServer({ revoked: () => true });
    const tok = fetcher();
    const at: number[] = [];
    const c = makeClient(server, {
      auth: (o) => {
        at.push(Date.now());
        return tok.f(o);
      },
    });
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => values.length > 0, 120_000);
    expect(values).toEqual([null]);
    const gaps = at.slice(1).map((x, i) => Math.round((x - at[i]!) / 1000));
    expect(gaps).toEqual([0, 1, 2, 4, 8, 16, 32]);
    expect(tok.calls).toEqual([undefined, true, true, true, true, true, true, true]);
    c.close();
  });
});

describe("what watchAuth says of a revoked token", () => {
  /** What its listeners were told: `*` while a newer token is awaited. */
  const follow = (c: EmberClient) => {
    const w = watchAuth(c);
    const seen: string[] = [];
    w.subscribe(() => seen.push(w.getSnapshot().status + (w.getSnapshot().refreshing ? "*" : "")));
    return seen;
  };

  it("a refused `auth`: refreshing along the backoff, then authenticated", async () => {
    let refuseUpTo = 0;
    const server = messagesServer({ revoked: (t) => Number(t.split(":")[2]) <= refuseUpTo });
    const c = makeClient(server, { auth: fetcher().f });
    const seen = follow(c);
    c.subscribe(me, {}, {}, () => {});
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    refuseUpTo = 4_000_000_003;
    server.revokeSockets(SHARD);
    await until(() => server.open(SHARD)[0]?.identity?.exp === 4_000_000_004, 10_000);
    // A token sent looks good until its refusal comes; never signed out meanwhile.
    expect(seen.slice(0, 2)).toEqual(["authenticated", "authenticated*"]);
    expect(new Set(seen)).toEqual(new Set(["authenticated", "authenticated*"]));
    expect(seen.at(-1)).toBe("authenticated");
    c.close();
  });

  it("a source with nothing newer: refreshing until the backoff gives up, then refused", async () => {
    const server = messagesServer({ revoked: () => false });
    const c = makeClient(server, { auth: () => "user:ana:4000000001", onError: () => {} });
    const seen = follow(c);
    c.subscribe(me, {}, {}, () => {});
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    server.revokeSockets(SHARD);
    await until(() => seen.at(-1) === "refused", 120_000);
    expect(seen).toEqual(["authenticated", "authenticated*", "refused"]);
    c.close();
  });

  it("a refused `hello`: refreshing until the next socket, then refused once it gives up", async () => {
    let revoked = true;
    const server = messagesServer({ revoked: () => revoked });
    const c = makeClient(server, { auth: fetcher().f });
    const seen = follow(c);
    const w = watchAuth(c);
    let last = Date.now();
    let was = w.getSnapshot();
    const ms = { waiting: 0, not: 0 };
    w.subscribe(() => {
      if (was.status === "authenticated") ms[was.refreshing ? "waiting" : "not"] += Date.now() - last;
      [last, was] = [Date.now(), w.getSnapshot()];
    });
    c.subscribe(me, {}, {}, () => {});
    await until(() => seen.at(-1) === "refused", 120_000);
    expect(new Set(seen.slice(0, -1))).toEqual(new Set(["authenticated", "authenticated*"]));
    // The whole backoff (1, 2, 4... 32 s) shows as refreshing.
    expect(ms.waiting).toBeGreaterThanOrEqual(63_000);
    expect(ms.not).toBeLessThan(1_000);
    revoked = false;
    c.close();
  });

  it("over HTTP: refreshing while the fresh token comes, refused when it was refused too (a 400, as the runtime answers)", async () => {
    const server = messagesServer({ revoked: () => true });
    let n = 0;
    let give!: () => void;
    const held = new Promise<void>((r) => (give = r));
    const c = new EmberClient({ url: "https://ember.test", WebSocket: null, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: async (o) => (o?.fresh && (await held), `user:ana:${4_000_000_000 + ++n}`) });
    const seen = follow(c);
    const q = c.query(list, { channel: "a" }).catch((x: unknown) => x);
    await until(() => seen.at(-1) === "authenticated*");
    give();
    await settled(q, 10_000);
    expect(seen.at(-1)).toBe("refused");
    c.close();
  });
});

describe("revoked refusals over HTTP", () => {
  const httpClient = (server: ReturnType<typeof messagesServer>, auth: AuthTokenFetcher) =>
    new EmberClient({ url: "https://ember.test", WebSocket: null, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth });

  it("retries with a fresh token, then once more 2 s after a second refusal, then fails with `revoked` (each refusal a 400, as the runtime answers a query)", async () => {
    const server = messagesServer({ revoked: () => true });
    const tok = fetcher();
    const statuses: number[] = [];
    const c = new EmberClient({
      url: "https://ember.test",
      WebSocket: null,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await server.fetch(input, init);
        statuses.push(res.status);
        return res;
      }) as typeof fetch,
      connectivity: null,
      heartbeat: false,
      defaultShard: SHARD,
      auth: tok.f,
    });
    const t0 = Date.now();
    const e = (await settled(c.query(list, { channel: "a" }).catch((x: unknown) => x), 10_000)) as EmberError;
    expect(e).toBeInstanceOf(EmberError);
    expect(e.code).toBe("unauthenticated");
    expect(e.data).toEqual({ revoked: true });
    expect(tok.calls).toEqual([undefined, true, true]);
    expect(server.httpRequests).toHaveLength(3);
    expect(statuses).toEqual([400, 400, 400]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2_000);
    c.close();
  });

  it("the second retry is accepted with the shard's clock S = 1 s ahead of the Auth DO's", async () => {
    // The shard refuses a token with iat × 1000 ≤ r.at (its clock); the Auth DO mints with its own clock, 1 s behind.
    const S = 1_000;
    let rAt = 0;
    const iat = (t: string) => Number(t.split(":")[3]);
    const server = messagesServer({
      revoked: (t) => iat(t) * 1000 <= rAt,
      verify: (t) => ({ subject: t.split(":")[1]! }),
    });
    const calls: Array<boolean | undefined> = [];
    const mint = (o?: { fresh?: boolean }) => {
      calls.push(o?.fresh);
      // A plain fetch hands back a cached token (from before the revocation); a fresh one is minted at the DO.
      return o?.fresh ? `user:ana:x:${Math.floor((Date.now() - S) / 1000)}` : "user:ana:x:1";
    };
    const c = httpClient(server, mint);
    // Revoked at a shard time just past a second boundary: the DO's clock reads the second before.
    rAt = Math.ceil(Date.now() / 1000) * 1000 + 10;
    await settled(new Promise((r) => setTimeout(r, rAt - Date.now())));
    const v = await settled(c.query(list, { channel: "a" }), 10_000);
    expect(v).toEqual([]);
    expect(calls).toEqual([undefined, true, true]);
    const sent = server.httpRequests.map((r) => iat(r.authorization!.slice(7)));
    expect(sent[1]! * 1000).toBeLessThanOrEqual(rAt); // the first fresh token: refused again
    expect(sent[2]! * 1000).toBeGreaterThan(rAt); // 2 s later: accepted
    c.close();
  });

  it("a first fresh fetch that hands back the refused token still gets the delayed one 2 s later", async () => {
    const server = messagesServer({ revoked: (t) => t === "user:ana:4000000001" });
    const calls: Array<boolean | undefined> = [];
    const at: number[] = [];
    let next = "user:ana:4000000001";
    const c = httpClient(server, (o) => {
      calls.push(o?.fresh);
      at.push(Date.now());
      const t = next;
      // A cache that only has the new token after a moment.
      if (o?.fresh) next = "user:ana:4000000002";
      return t;
    });
    const t0 = Date.now();
    expect(await settled(c.query(list, { channel: "a" }), 10_000)).toEqual([]);
    expect(calls).toEqual([undefined, true, true]);
    expect(at[2]! - t0).toBeGreaterThanOrEqual(2_000);
    expect(server.httpRequests.map((r) => r.authorization)).toEqual(["Bearer user:ana:4000000001", "Bearer user:ana:4000000002"]);
    c.close();
  });

  it("close() during the 2 s wait ends it at once: no timer left, the call fails with the refusal, nothing sent again", async () => {
    const server = messagesServer({ revoked: () => true });
    const tok = fetcher();
    const c = httpClient(server, tok.f);
    let outcome: unknown = "pending";
    c.query(list, { channel: "a" }).then(
      (v) => (outcome = v),
      (e: unknown) => (outcome = e),
    );
    // The first call and its fresh retry, both refused: the client now waits 2 s.
    await until(() => server.httpRequests.length === 2);
    const t0 = Date.now();
    expect(vi.getTimerCount()).toBe(1);
    c.close();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(Date.now()).toBe(t0); // no simulated time passed
    expect(vi.getTimerCount()).toBe(0);
    expect((outcome as EmberError).code).toBe("unauthenticated");
    expect(server.httpRequests).toHaveLength(2);
    expect(tok.calls).toEqual([undefined, true]);
  });

  it("the first revoked retry always asks for a fresh token, even when another call renewed the token meanwhile", async () => {
    // A plain fetch answers a cached token from before the revocation; only a fresh one gets past it.
    const calls: Array<boolean | undefined> = [];
    const plain = "user:ana:4000000001";
    const server = messagesServer({ revoked: (t) => t !== "user:ana:4000000009" });
    let first = true;
    const c = httpClient(server, (o) => {
      calls.push(o?.fresh);
      if (o?.fresh) return "user:ana:4000000009";
      // The first plain fetch: an older token; later plain fetches: the cached one (a concurrent refresh's answer).
      if (first) {
        first = false;
        return "user:ana:4000000000";
      }
      return plain;
    });
    // Renew to the cached plain token, as a concurrent scheduled refresh would, between the send and the refusal.
    const fetch0 = server.fetch;
    let renewed = false;
    (c as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (input, init) => {
      const res = await fetch0(input, init);
      if (!renewed) {
        renewed = true;
        await (c as unknown as { fetchToken(): Promise<string | null> }).fetchToken();
      }
      return res;
    };
    expect(await settled(c.query(list, { channel: "a" }), 5_000)).toEqual([]);
    expect(calls).toEqual([undefined, undefined, true]);
    // Two requests: the refused one and the fresh retry, never the plain token in between.
    expect(server.httpRequests.map((r) => r.authorization)).toEqual(["Bearer user:ana:4000000000", "Bearer user:ana:4000000009"]);
    c.close();
  });

  it("calls refused after the revocation's fresh fetch answered share its token: one fresh fetch, not one per call", async () => {
    const server = messagesServer({ revoked: (t) => t === "user:ana:4000000001" });
    const tok = fetcher();
    const gates: Array<() => void> = [];
    let n = 0;
    const c = new EmberClient({
      url: "https://ember.test",
      WebSocket: null,
      // The first two answers (both refused) are held, then delivered one after the other.
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await server.fetch(input, init);
        if (++n <= 2) await new Promise<void>((r) => gates.push(r));
        return res;
      }) as typeof fetch,
      connectivity: null,
      heartbeat: false,
      defaultShard: SHARD,
      auth: tok.f,
    });
    const q1 = c.query(list, { channel: "a" });
    await until(() => gates.length === 1);
    const q2 = c.query(list, { channel: "b" });
    await until(() => gates.length === 2);
    gates[0]!();
    expect(await settled(q1, 5_000)).toEqual([]);
    gates[1]!();
    expect(await settled(q2, 5_000)).toEqual([]);
    expect(tok.calls).toEqual([undefined, true]);
    expect(server.httpRequests.map((r) => r.authorization)).toEqual(["Bearer user:ana:4000000001", "Bearer user:ana:4000000001", "Bearer user:ana:4000000002", "Bearer user:ana:4000000002"]);
    c.close();
  });

  it("a plain 401 still gets exactly one retry, with no fresh request", async () => {
    const server = messagesServer({ verify: () => null });
    const tok = fetcher();
    const c = httpClient(server, tok.f);
    const e = (await settled(c.query(list, { channel: "a" }).catch((x: unknown) => x))) as EmberError;
    expect(e.code).toBe("unauthenticated");
    expect(e.data).toBeUndefined();
    expect(tok.calls).toEqual([undefined, undefined]);
    c.close();
  });

  it("a batch entry refused as revoked, queued before any token was known, is refused (identity_changed) when the identity changed while the batch was out", async () => {
    let answer: ((r: Response) => void) | null = null;
    const posts: string[] = [];
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      posts.push(`${path} ${new Headers(init?.headers).get("authorization")}`);
      if (path === "/api/query/batch") return new Promise<Response>((r) => (answer = r));
      return json({ ok: true, value: "bob's", version: 1, epoch: "e", ik: "k" });
    }) as typeof globalThis.fetch;
    let user = "ana";
    // JWT-shaped, so the client learns who each one is.
    const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub, exp: 4_000_000_001 })).replace(/=+$/, "")}.sig`;
    const c = new EmberClient({ url: "https://ember.test", WebSocket: null, fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: () => jwt(user) });
    const a = c.query(list, { channel: "a" }).catch((e: unknown) => e);
    const b = c.query(list, { channel: "b" }).catch((e: unknown) => e);
    await until(() => answer !== null);
    // Another identity learned while the batch is out (a refresh answering for someone else).
    user = "bob";
    await (c as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
    const revoked = { ok: false, error: { code: "unauthenticated", message: "access revoked: sign in again", revoked: true } };
    answer!(json({ ok: true, results: [{ ok: true, value: "ana's", version: 1, epoch: "e", ik: "k" }, revoked] }));
    expect(await settled(a)).toBe("ana's");
    expect(((await settled(b)) as EmberError).code).toBe("identity_changed");
    // Never asked again as bob.
    expect(posts).toEqual([`/api/query/batch Bearer ${jwt("ana")}`]);
    c.close();
  });

  it("a batch entry refused as revoked is sent again alone, with a fresh token", async () => {
    const posts: Array<{ path: string; authorization: string | null }> = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const authorization = new Headers(init?.headers).get("authorization");
      posts.push({ path, authorization });
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      const revoked = { ok: false, error: { code: "unauthenticated", message: "access revoked: sign in again", revoked: true } };
      if (path === "/api/query/batch") return json({ ok: true, results: [{ ok: true, value: 1, version: 1, epoch: "e", ik: "k" }, revoked] });
      // The first token was issued before the revocation.
      if (authorization === "Bearer user:ana:4000000001") return json(revoked, 401);
      return json({ ok: true, value: 2, version: 1, epoch: "e", ik: "k" });
    }) as typeof globalThis.fetch;
    const tok = fetcher();
    const c = new EmberClient({ url: "https://ember.test", WebSocket: null, fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth: tok.f });
    const [a, b] = await settled(Promise.all([c.query(list, { channel: "a" }), c.query(list, { channel: "b" })]));
    expect([a, b]).toEqual([1, 2]);
    expect(posts.map((p) => p.path)).toEqual(["/api/query/batch", "/api/query", "/api/query"]);
    expect(tok.calls).toEqual([undefined, true]);
    c.close();
  });
});
