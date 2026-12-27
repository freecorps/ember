// Mutations of one shard run in the order of the calls, each once, whatever becomes of the token meanwhile: the shard
// refuses each `mut` that reaches it under an expired one by itself, so those behind them wait until they went out again.
// A seeded walk with a network that takes its time: tokens that expire with and without notice, renewals (also by another
// tab over the same socket), sources that fail for a while, sockets that drop, answers that are lost.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectivityEvent } from "../src/connectivity.ts";
import { unsafeRef, type EmberError } from "../src/index.ts";
import { multiTab } from "../src/multitab.ts";
import { FakeBrowser } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, slowSockets } from "./helpers.ts";
import { useRealTime, useSimulatedTime } from "./sim-time.ts";

const add = unsafeRef<"mutation">("notes:add");
const count = unsafeRef<"query">("messages:count");
const jwt = (sub: string, jti: number) => `h.${btoa(JSON.stringify({ sub, exp: 4e9 + jti, jti })).replace(/=+$/, "")}.s`;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** mulberry32 */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeEach(useSimulatedTime);
afterEach(useRealTime);

type Call = { tab: number; n: number; result?: string };

/** A name that is too long: the shard refuses the frame, with no answer to the call. */
const unanswered = unsafeRef<"mutation">(`notes:${"x".repeat(300)}`);

function setup(network: number, tabs: number) {
  const server = messagesServer({
    verify: (t) => ({ subject: (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub }),
    mutations: { "notes:add": (db, { tab, n }, ctx) => db.insert("notes", { tab, n, by: ctx.identity?.subject ?? null }) },
  });
  const WebSocket = slowSockets(server, network);
  const browser = new FakeBrowser();
  const calls: Call[] = [];
  let minted = 0;
  const all = Array.from({ length: Math.max(1, tabs) }, (_, tab) => {
    const state = { who: "ana", fails: false, same: false, takes: 5 };
    let last = "";
    const auth = async () => {
      const { who } = state;
      await new Promise((r) => setTimeout(r, state.takes));
      if (state.fails) throw new Error("the source is down");
      return state.same && last ? last : (last = jwt(who, ++minted));
    };
    const t = browser.tab();
    const listeners = new Set<(e: ConnectivityEvent) => void>();
    const client = makeClient(server, {
      WebSocket,
      connectivity: { subscribe: (f) => (listeners.add(f), () => listeners.delete(f)) },
      onError: () => {},
      auth,
      ...(tabs && { multiTab: multiTab({ locks: t.locks, BroadcastChannel: t.BroadcastChannel, lifecycle: false, openTimeoutMs: 2_000, clientIdTimeoutMs: 100 }) }),
    });
    client.subscribe(count, {}, {}, () => {});
    let n = 0;
    const call = () => {
      const c: Call = { tab, n: n++ };
      calls.push(c);
      client.mutation(add, { tab, n: c.n }).then(
        () => void (c.result = "ok"),
        (e: EmberError) => void (c.result = e.code),
      );
      return c;
    };
    const bad = () => void client.mutation(unanswered, {}).catch(() => {});
    /** This tab's own socket is gone for a while; the one the tabs share stays. */
    const away = async (ms: number) => {
      for (const f of listeners) f("offline");
      await pass(ms);
      for (const f of listeners) f("online");
    };
    /** A newer token of the same user, before the last one ended. */
    const renew = () => client.setAuth(auth);
    return { client, state, call, bad, away, renew };
  });
  const rows = (tab = 0) => server.rows(SHARD, "notes").filter((r) => r.tab === tab).map((r) => Number(r.n));
  return { server, calls, tabs: all, rows, close: () => all.forEach((t) => t.client.close()) };
}

const ascending = (xs: number[]) => xs.every((x, i) => !i || x > xs[i - 1]!);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("a token that expires with calls on their way", () => {
  it.each([true, false])("the later ones wait for the refused ones (told of it: %s)", async (notice) => {
    const t = setup(15, 0);
    await pass(200);
    t.server.expireAuth(SHARD, notice);
    for (let i = 0; i < 12; i++) {
      t.tabs[0]!.call();
      await pass(5);
    }
    await pass(500);
    expect(t.rows()).toEqual(upTo(12));
    t.close();
  });

  it("another tab renews the token of the shared socket first", async () => {
    const t = setup(15, 2);
    await pass(500);
    const [a, b] = t.tabs;
    // The second takes long to renew; the first one's token is on the socket meanwhile.
    b!.state.takes = 60;
    t.server.expireAuth(SHARD);
    for (let i = 0; i < 12; i++) {
      b!.call();
      a!.call();
      await pass(5);
    }
    await pass(1_000);
    expect([t.rows(0), t.rows(1)]).toEqual([upTo(12), upTo(12)]);
    t.close();
  });

  it("no newer token comes: every call is settled, none hangs, and the next session's run", async () => {
    const t = setup(15, 0);
    await pass(200);
    t.tabs[0]!.state.same = true;
    t.server.expireAuth(SHARD, false);
    for (let i = 0; i < 5; i++) {
      t.tabs[0]!.call();
      await pass(5);
    }
    await pass(500);
    expect(t.calls.map((c) => c.result)).toEqual(Array(5).fill("auth_expired"));
    // One that is called while the source is asked waits for the refused ones, and goes the same way.
    t.tabs[0]!.state.takes = 40;
    for (let i = 0; i < 2; i++) {
      t.tabs[0]!.call();
      await pass(45);
    }
    await pass(500);
    expect(t.calls.map((c) => c.result)).toEqual(Array(7).fill("auth_expired"));
    t.tabs[0]!.state.same = false;
    t.server.dropAll();
    t.tabs[0]!.call();
    await pass(500);
    expect(t.calls.at(-1)!.result).toBe("ok");
    t.close();
  });

  it("renewed as somebody else: what the user before called is dropped, the later calls run", async () => {
    const t = setup(15, 0);
    await pass(200);
    const [a] = t.tabs;
    a!.state.who = "bob";
    t.server.expireAuth(SHARD, false);
    for (let i = 0; i < 3; i++) a!.call();
    await pass(200);
    expect(t.calls.map((c) => c.result)).toEqual(Array(3).fill("identity_changed"));
    a!.call();
    await pass(200);
    expect(t.server.rows(SHARD, "notes").map((r) => [r.n, r.by])).toEqual([[3, "bob"]]);
    t.close();
  });

  it("`discardPending` while some wait: none of them goes out", async () => {
    const t = setup(15, 0);
    await pass(200);
    t.server.expireAuth(SHARD, false);
    for (let i = 0; i < 3; i++) t.tabs[0]!.call();
    await pass(32);
    for (let i = 0; i < 3; i++) t.tabs[0]!.call();
    await t.tabs[0]!.client.discardPending();
    await pass(500);
    expect(t.rows()).toEqual([]);
    expect(t.calls.every((c) => c.result)).toBe(true);
    t.close();
  });

  it.each([0, 2])("a call that never gets an answer holds nobody back once the token is renewed (%s tabs)", async (tabs) => {
    const t = setup(15, tabs);
    await pass(500);
    for (const tab of t.tabs) tab.bad();
    await pass(50);
    for (let round = 1; round <= 3; round++) {
      // Two of them renewed as they are on their way, the last long after.
      if (round < 3) for (const tab of t.tabs) tab.bad();
      t.server.expireAuth(SHARD);
      await pass(56);
      for (const tab of t.tabs) for (let i = 0; i < 4; i++) tab.call();
      await pass(200);
      for (const [i] of t.tabs.entries()) expect(t.rows(i)).toEqual(upTo(4 * round));
    }
    t.close();
  });

  it("nor when its tab's socket starts over, and it is sent again", async () => {
    const t = setup(15, 2);
    await pass(500);
    const b = t.tabs[1]!;
    b.bad();
    await pass(50);
    await b.away(5);
    b.call();
    await pass(200);
    expect(t.rows(1)).toEqual([0]);
    t.close();
  });

  it("a tab whose socket starts over sends its call again: the next ones wait for that one, also when it is refused", async () => {
    const t = setup(40, 2);
    await pass(500);
    const b = t.tabs[1]!;
    b.call();
    // On its way, and refused as it arrives; its answer goes to a socket that is gone.
    t.server.expireAuth(SHARD, false);
    await b.away(5);
    for (let i = 0; i < 4; i++) {
      b.call();
      await pass(10);
    }
    await pass(1_000);
    expect(t.rows(1)).toEqual(upTo(5));
    t.close();
  });

  it("nothing on its way as the token is renewed: a call goes out at once", async () => {
    const t = setup(50, 0);
    await pass(500);
    t.server.expireAuth(SHARD);
    // (50 ms for the notice, 5 for the source.)
    await pass(56);
    t.tabs[0]!.call();
    await pass(51);
    expect(t.rows()).toEqual([0]);
    t.close();
  });
});

describe("what the shard has handled, asked with a marker", () => {
  type Step = [ms: number, f: (t: ReturnType<typeof setup>) => unknown];
  /** Two tabs over one socket (or one alone), 40 ms each way; the steps by their time from the start. */
  const steps = (...at: Step[]) => run(2, ...at);
  async function run(tabs: number, ...at: Step[]) {
    const t = setup(40, tabs);
    await pass(500);
    for (const tab of t.tabs) tab.state.takes = 0;
    let now = 0;
    for (const [ms, f] of at) {
      await pass(ms - now);
      now = ms;
      f(t);
    }
    await pass(1_000);
    t.close();
    return t;
  }

  it("one that was refused and waits for a token stays ahead", async () => {
    const t = await run(0,
      [0, (x) => (x.server.expireAuth(SHARD, false), x.tabs[0]!.call())],
      [35, (x) => x.tabs[0]!.call()],
      // The first one's refusal comes at 80, and asks for a token that takes long; a fresher one is on the socket before.
      [45, (x) => (x.server.revokeSockets(SHARD), (x.tabs[0]!.state.takes = 200))],
      [82, (x) => (x.tabs[0]!.state.takes = 5)],
      [200, (x) => x.tabs[0]!.call()],
    );
    expect(t.rows()).toEqual([0, 1, 2]);
  });

  it("its answer is about what went before it only: a later one that is refused still goes first", async () => {
    const t = await steps(
      [0, (x) => x.tabs[0]!.call()],
      [10, (x) => x.tabs[0]!.renew()],
      [14, (x) => x.tabs[1]!.call()],
      // (Under the first new token, which ends as it arrives.)
      [52, (x) => x.server.expireAuth(SHARD, false)],
      [60, (x) => x.tabs[0]!.renew()],
      [91, (x) => x.tabs[1]!.call()],
    );
    expect(t.rows(1)).toEqual([0, 1]);
  });

  it("a tab that asks for itself hears of its calls that wait at the leader too", async () => {
    const t = await steps(
      [0, (x) => x.tabs[1]!.call()],
      [5, (x) => x.tabs[0]!.renew()],
      // It waits there for the one before it, until 85, and is refused at 125.
      [10, (x) => x.tabs[1]!.call()],
      [15, (x) => x.tabs[1]!.renew()],
      [88, (x) => x.tabs[0]!.renew()],
      [97, (x) => x.tabs[1]!.call()],
      [110, (x) => x.server.expireAuth(SHARD, false)],
    );
    expect(t.rows(1)).toEqual([0, 1, 2]);
  });
});

async function walk(seed: number, tabs: number): Promise<string[]> {
  const rnd = random(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const t = setup([1, 10, 40][int(3)]!, tabs);
  await pass(300);
  const log: string[] = [];
  for (let step = 0; step < 60; step++) {
    const tab = t.tabs[int(t.tabs.length)]!;
    const x = rnd();
    if (x < 0.62) for (let i = int(3); i >= 0; i--) tab.call();
    else if (x < 0.78) {
      const told = rnd() < 0.5;
      t.server.expireAuth(SHARD, told);
      log.push(`${step}: expired${told ? "" : ", not told"}`);
    } else if (x < 0.81) {
      t.server.dropAll();
      log.push(`${step}: dropped`);
    } else if (x < 0.83) {
      tab.renew();
      log.push(`${step}: tab ${t.tabs.indexOf(tab)} renews`);
    } else if (x < 0.88) {
      tab.bad();
      log.push(`${step}: one with no answer`);
    } else if (x < 0.9) {
      const ms = int(30);
      await tab.away(ms);
      log.push(`${step}: tab ${t.tabs.indexOf(tab)} away ${ms} ms`);
    } else if (x < 0.94) {
      for (const s of t.server.open(SHARD)) s.hold();
      await pass(int(20));
      t.server.dropAll();
      log.push(`${step}: answers lost`);
    } else {
      tab.state.takes = [1, 5, 30, 90][int(4)]!;
      tab.state.fails = rnd() < 0.2;
      log.push(`${step}: source ${tab.state.takes} ms${tab.state.fails ? ", failing" : ""}`);
    }
    await pass(int(30));
  }
  for (const tab of t.tabs) tab.state.fails = false;
  t.server.dropAll();
  await pass(20_000);
  const wrong: string[] = [];
  const last = t.tabs.map((tab) => tab.call());
  await pass(1_000);
  last.forEach((c) => c.result !== "ok" && wrong.push(`tab ${c.tab}: the last call: ${c.result}`));
  t.tabs.forEach((_, i) => {
    const rows = t.rows(i);
    const mine = t.calls.filter((c) => c.tab === i);
    if (!ascending(rows)) wrong.push(`tab ${i}: ran as ${rows.join(" ")}`);
    for (const c of mine) {
      if (!c.result) wrong.push(`tab ${i}: ${c.n} has no answer`);
      else if (c.result === "ok" && !rows.includes(c.n)) wrong.push(`tab ${i}: ${c.n} did not run`);
    }
  });
  t.close();
  await pass(100);
  return wrong.map((w) => `seed ${seed}, ${tabs} tabs: ${w}\n  ${log.join("\n  ")}`);
}

/** `EMBER_ORDER_SEEDS=from-to` runs others. */
const [from, to] = (process.env.EMBER_ORDER_SEEDS ?? "1-60").split("-").map(Number) as [number, number];
it.each([0, 2, 3])("each once and in the order of the calls, at random (%s tabs over one socket)", async (tabs) => {
  const wrong: string[] = [];
  for (let seed = from; seed <= to && wrong.length < 3; seed++) wrong.push(...(await walk(seed, tabs)));
  expect(wrong.join("\n")).toBe("");
}, 60_000);
