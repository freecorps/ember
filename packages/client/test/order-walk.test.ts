// Mutations of one shard run in the order of the calls, each once, whatever becomes of the token meanwhile: the shard
// refuses each `mut` that reaches it under an expired one by itself, so those behind them wait until they went out again.
// A seeded walk with a network that takes its time: tokens that expire with and without notice, renewals (also by another
// tab over the same socket), sources that fail for a while, sockets that drop, answers that are lost.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    const t = browser.tab();
    const client = makeClient(server, {
      WebSocket,
      onError: () => {},
      auth: async () => {
        const { who } = state;
        await new Promise((r) => setTimeout(r, state.takes));
        if (state.fails) throw new Error("the source is down");
        return state.same && last ? last : (last = jwt(who, ++minted));
      },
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
    return { client, state, call };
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
    else if (x < 0.8) {
      const told = rnd() < 0.5;
      t.server.expireAuth(SHARD, told);
      log.push(`${step}: expired${told ? "" : ", not told"}`);
    } else if (x < 0.86) {
      t.server.dropAll();
      log.push(`${step}: dropped`);
    } else if (x < 0.92) {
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
