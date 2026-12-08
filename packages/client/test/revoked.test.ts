// #217 b4 (docs/design/auth-refresh.md §5.1): a refusal marked `revoked: true` makes the client ask its fetcher for a
// fresh token (`{ fresh: true }`) and retry: `authExpired`, a refused `auth`, a refused `hello` (the socket starts over
// with backoff 1, 2, 4, 8, 16, 32 s instead of running signed out), and HTTP calls (a fresh retry, then one more 2 s
// later). On simulated time: no real waits.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmberClient, EmberError, unsafeRef, type AuthTokenFetcher } from "../src/index.ts";
import { makeClient, messagesServer, SHARD } from "./helpers.ts";
import { settled, until, useRealTime, useSimulatedTime } from "./sim-time.ts";

const list = unsafeRef<"query">("messages:list");
const me = unsafeRef<"query">("users:me");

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
    await until(() => tok.calls.length === 2);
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

describe("revoked refusals over HTTP", () => {
  const httpClient = (server: ReturnType<typeof messagesServer>, auth: AuthTokenFetcher) =>
    new EmberClient({ url: "https://ember.test", WebSocket: null, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: SHARD, auth });

  it("retries with a fresh token, then once more 2 s after a second refusal, then fails with `revoked`", async () => {
    const server = messagesServer({ revoked: () => true });
    const tok = fetcher();
    const c = httpClient(server, tok.f);
    const t0 = Date.now();
    const e = (await settled(c.query(list, { channel: "a" }).catch((x: unknown) => x), 10_000)) as EmberError;
    expect(e).toBeInstanceOf(EmberError);
    expect(e.code).toBe("unauthenticated");
    expect(e.data).toEqual({ revoked: true });
    expect(tok.calls).toEqual([undefined, true, true]);
    expect(server.httpRequests).toHaveLength(3);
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
