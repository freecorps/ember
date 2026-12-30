// Slice 4c of the bucketed catalog (#218, docs/design/catalog.md §5 "Clients (slice 4c)"): a shard that holds
// mutations until it registers closes the holding sockets with 1013 at the end of each failed period. The client keeps
// its reconnection `attempt` across the `ready` that follows a 1013 close, until a mutation of that shard gets a final
// `mres` or a socket stays open 60 s, so consecutive 1013 closes back off instead of reconnecting at the first delay
// each time. Nothing else changes: held mutations are resent after `ready`, in queue order, and settle once.
//
// Simulated time (test/sim-time.ts) with `random: () => 1`, so a reconnection delay is exactly its cap.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unsafeRef, type ConnectivityEvent, type EmberClient } from "../src/index.ts";
import type { FakeEmberServer, FakeSocket } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD } from "./helpers.ts";
import { elapse, settled, until, useRealTime, useSimulatedTime } from "./sim-time.ts";

const list = unsafeRef<"query">("messages:list");
const send = unsafeRef<"mutation">("messages:send");
const BACKOFF = { initialMs: 100, maxMs: 1_600 };

/** A client whose socket constructions are timestamped: `opens[i]` is when socket `i` was created (simulated ms). */
function setup(server: FakeEmberServer, extra: Parameters<typeof makeClient>[1] = {}) {
  const opens: number[] = [];
  const Base = server.WebSocket;
  const WebSocket = class {
    constructor(url: string) {
      opens.push(Date.now());
      return new Base(url);
    }
  } as unknown as new (url: string) => FakeSocket;
  const client = makeClient(server, { WebSocket, random: () => 1, backoff: BACKOFF, ...extra });
  // A subscription keeps the shard's connection needed between mutations.
  client.subscribe(list, { channel: "c" }, undefined, () => {});
  return { client, opens };
}

/** Closes the shard's holding sockets with 1013 and waits for the next socket: the reconnection delay. */
async function closeAndReconnect(server: FakeEmberServer, opens: number[]): Promise<number> {
  const n = opens.length;
  const at = Date.now();
  expect(server.closeHolding(SHARD)).toBe(1);
  await until(() => opens.length > n && server.open(SHARD).length === 1 && server.heldMutations(SHARD) > 0, 120_000);
  return opens[n]! - at;
}

describe("reconnection after a 1013 close (catalog slice 4c)", () => {
  let server: FakeEmberServer;
  let client: EmberClient | null = null;
  beforeEach(() => {
    useSimulatedTime();
    server = messagesServer();
  });
  afterEach(async () => {
    await client?.close();
    client = null;
    useRealTime();
  });

  it("consecutive 1013 closes back off across `ready` up to the configured maximum; the held mutation is resent each time and settles once", async () => {
    const s = setup(server);
    client = s.client;
    server.holdMutations(SHARD);
    let outcomes = 0;
    const p = client.mutation(send, { channel: "c", body: "hi" }).finally(() => outcomes++);
    await until(() => server.heldMutations(SHARD) === 1);
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) delays.push(await closeAndReconnect(server, s.opens));
    // 100, 200, 400 … and never past maxMs. A client before slice 4c waits 100 each time (`ready` reset `attempt`).
    expect(delays).toEqual([100, 200, 400, 800, 1_600, 1_600]);
    expect(outcomes).toBe(0);
    server.releaseMutations(SHARD);
    expect(await settled(p)).toBeTypeOf("string");
    expect(outcomes).toBe(1);
    expect(server.rows(SHARD, "messages")).toHaveLength(1);
  });

  it("a Worker that says when to come back: the next socket waits it out and its backoff, once, and a minute at most", async () => {
    const s = setup(server);
    client = s.client;
    const told = async (frame: Record<string, unknown>) => {
      const n = s.opens.length;
      await until(() => server.open(SHARD).length === 1);
      const [ws] = server.open(SHARD);
      ws!.deliver(JSON.stringify({ t: "err", code: "shard_rate_limited", message: "later", ...frame }));
      await until(() => true);
      ws!.drop(1013, "shard_rate_limited");
      const at = Date.now();
      await until(() => s.opens.length > n, 200_000);
      return s.opens[n]! - at;
    };
    expect([await told({ retryAfterMs: 10_000 }), await told({}), await told({ retryAfterMs: 1e9 }), await told({ retryAfterMs: -5 })]).toEqual([10_100, 200, 60_400, 800]);
  });

  /** When each socket was opened, in simulated ms from the first, on a Worker that refuses every one for 10 s. */
  function refusedFor10s(extra: Parameters<typeof makeClient>[1]) {
    const at: number[] = [];
    const Base = server.WebSocket;
    const WebSocket = class {
      constructor(url: string) {
        at.push(Date.now());
        const ws = new Base(url);
        setTimeout(() => {
          ws.deliver(JSON.stringify({ t: "err", code: "shard_rate_limited", message: "later", retryAfterMs: 10_000 }));
          setTimeout(() => ws.drop(1013, "shard_rate_limited"));
        });
        return ws;
      }
    } as unknown as new (url: string) => FakeSocket;
    client = makeClient(server, { WebSocket, random: () => 1, backoff: BACKOFF, ...extra });
    client.subscribe(list, { channel: "c" }, undefined, () => {});
    return async (ms: number) => {
      await elapse(ms);
      return at.map((t) => Math.round((t - at[0]!) / 1_000));
    };
  }
  const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify({ sub: "ana", ...claims })).toString("base64url")}.y`;

  it("coming back to the tab, or online, does not end the wait that a Worker asked for", async () => {
    let tell!: (e: ConnectivityEvent) => void;
    const after = refusedFor10s({ connectivity: { subscribe: (emit) => ((tell = emit), () => {}) } });
    await after(500);
    for (let i = 0; i < 5; i++) {
      tell(i % 2 ? "background" : "offline");
      await after(500);
      tell(i % 2 ? "foreground" : "online");
      expect(await after(500)).toEqual([0]);
    }
    expect(await after(7_000)).toEqual([0, 10]);
  });

  it("the wait that a Worker asked for is one, however many tries fail before there is a socket", async () => {
    let fails = false;
    const after = refusedFor10s({
      tokenInUpgrade: true,
      auth: async () => {
        if (fails) throw new Error("no network");
        return jwt({ exp: Date.now() / 1_000 + 5 });
      },
      onError: () => {},
    });
    await after(500);
    fails = true;
    await after(21_500);
    fails = false;
    // (The backoff goes up to 1.6 s. With 10 s more for each try, they would be at about 10, 20 and 31 s.)
    const [, second, ...more] = await after(3_000);
    expect([second! >= 22 && second! <= 24, more]).toEqual([true, []]);
  });

  it("a client that does not give its token with the socket has one try each time, not another once it knows the token", async () => {
    const after = refusedFor10s({ auth: () => new Promise((ok) => setTimeout(ok, 50, jwt({ exp: 9e9 }))) });
    expect(await after(15_000)).toEqual([0, 10]);
  });

  it("a final `mres` of the shard ends the kept backoff", async () => {
    const s = setup(server);
    client = s.client;
    server.holdMutations(SHARD);
    const p = client.mutation(send, { channel: "c", body: "a" });
    await until(() => server.heldMutations(SHARD) === 1);
    expect([await closeAndReconnect(server, s.opens), await closeAndReconnect(server, s.opens)]).toEqual([100, 200]);
    server.releaseMutations(SHARD);
    await settled(p);
    // Held again: the next 1013 close reconnects at the first delay.
    server.holdMutations(SHARD);
    void client.mutation(send, { channel: "c", body: "b" }).catch(() => {});
    await until(() => server.heldMutations(SHARD) === 1);
    expect(await closeAndReconnect(server, s.opens)).toBe(100);
  });

  it("a socket open 60 s ends the kept backoff; one open less than that does not", async () => {
    const s = setup(server);
    client = s.client;
    server.holdMutations(SHARD);
    void client.mutation(send, { channel: "c", body: "a" }).catch(() => {});
    await until(() => server.heldMutations(SHARD) === 1);
    expect([await closeAndReconnect(server, s.opens), await closeAndReconnect(server, s.opens)]).toEqual([100, 200]);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(await closeAndReconnect(server, s.opens)).toBe(400);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await closeAndReconnect(server, s.opens)).toBe(100);
  });

  it("a close with any other code keeps today's behavior: `ready` resets the backoff", async () => {
    const s = setup(server);
    client = s.client;
    await until(() => server.open(SHARD).length === 1);
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      const n = s.opens.length;
      const at = Date.now();
      server.open(SHARD)[0]!.drop(1006);
      await until(() => s.opens.length > n && server.open(SHARD).length === 1, 10_000);
      delays.push(s.opens[n]! - at);
    }
    expect(delays).toEqual([100, 100, 100]);
  });

  it("a 1013 from anything else (no mutation held) only slows reconnects, within the configured maximum", async () => {
    const s = setup(server);
    client = s.client;
    await until(() => server.open(SHARD).length === 1);
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const n = s.opens.length;
      const at = Date.now();
      server.open(SHARD)[0]!.drop(1013, "try again later");
      await until(() => s.opens.length > n && server.open(SHARD).length === 1, 10_000);
      delays.push(s.opens[n]! - at);
    }
    expect(delays).toEqual([100, 200, 400, 800, 1_600, 1_600, 1_600]);
  });

  it("held mutations are resent after `ready` in queue order and each settles exactly once; an app error named Unavailable rejects", async () => {
    const order: string[] = [];
    server = messagesServer({
      mutations: {
        "messages:send": (db, { channel, body }) => {
          order.push(body as string);
          if (body === "unavailable") throw Object.assign(new Error("app says unavailable"), { code: "Unavailable" });
          return db.insert("messages", { channel, body });
        },
      },
    });
    const s = setup(server);
    client = s.client;
    server.holdMutations(SHARD);
    const settledOnce: string[] = [];
    const m1 = client.mutation(send, { channel: "c", body: "one" }).then((v) => (settledOnce.push("one"), v));
    const m2 = client.mutation(send, { channel: "c", body: "unavailable" }).then(
      () => settledOnce.push("unavailable:ok"),
      (e: unknown) => (settledOnce.push("unavailable:rejected"), e),
    );
    await until(() => server.heldMutations(SHARD) === 2);
    await closeAndReconnect(server, s.opens);
    await until(() => server.heldMutations(SHARD) === 2);
    server.releaseMutations(SHARD);
    await settled(m1);
    const err = await settled(m2);
    expect(order).toEqual(["one", "unavailable"]);
    expect(settledOnce).toEqual(["one", "unavailable:rejected"]);
    expect(err).toMatchObject({ code: "Unavailable" });
  });
});
