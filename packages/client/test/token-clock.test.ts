// When a token is renewed on a device whose clock is wrong (#699): by its own lifetime (`exp - iat`), not by that clock.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unsafeRef, watchAuth, type EmberClientOptions, type EmberError } from "../src/index.ts";
import { FakeBrowser, type FakeEmberServer } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, slowSockets } from "./helpers.ts";
import { hubLoadTracker, settled, until, useRealTime, useSimulatedTime } from "./sim-time.ts";

const me = unsafeRef<"query">("users:me");
const send = unsafeRef<"mutation">("messages:send");
const S = 1_000;
const MIN = 60 * S;
const HOUR = 60 * MIN;

/** How far the device's clock is ahead of the server's. */
let ahead = 0;
const serverNow = () => Date.now() - ahead;
const claims = (t: string) => JSON.parse(atob(t.split(".")[1]!)) as { sub: string; iat?: number; exp: number };
let minted = 0;
/** A token of the server's: `age` old, and living `life` in all. */
const mint = (life: number, { age = 0, iat = true as boolean | number, sub = "ana" } = {}) => {
  const at = Math.floor((serverNow() - age) / S);
  return `h.${btoa(JSON.stringify({ sub, jti: ++minted, exp: at + life / S, ...(iat ? { iat: iat === true ? at : iat } : {}) })).replace(/=+$/, "")}.sig`;
};
/** Tokens are checked by the server's clock; its sockets are expired by hand (`expireAuth`), or by that clock too. */
const serverOf = (byClock = false) => messagesServer({ verify: (t) => (claims(t).exp * S > serverNow() ? { subject: claims(t).sub, ...(byClock ? { exp: claims(t).exp + ahead / S } : {}) } : null) });

/** A source with a cache of its own: the token it has, `age` old at first, until less than 30 s of it are left. */
const cached = (age: number, life = 10 * MIN) => {
  let token = mint(life, { age });
  return () => (claims(token).exp * S - serverNow() > 30 * S ? token : (token = mint(life)));
};

const open: Array<() => void> = [];
beforeEach(() => {
  useSimulatedTime();
  vi.setSystemTime(1_800_000_000_000);
  ahead = 0;
});
afterEach(() => {
  for (const f of open.splice(0)) f();
  useRealTime();
});

function start(source: () => string, opts: Partial<EmberClientOptions> = {}, server: FakeEmberServer = serverOf()) {
  const asked: number[] = [];
  const auth = () => {
    asked.push(Date.now());
    return source();
  };
  const c = makeClient(server, { auth, ...opts });
  open.push(() => c.close());
  const w = watchAuth(c);
  const seen: string[] = [];
  open.push(w.subscribe(() => seen.push(w.getSnapshot().status + (w.getSnapshot().refreshing ? "*" : ""))));
  const values: unknown[] = [];
  c.subscribe(me, {}, {}, (s) => values.push(s.status === "success" ? s.value : s.status));
  return { c, server, asked, seen, now: () => w.getSnapshot(), values };
}
/** Minutes at a time: from one timer to the next (`elapse` goes by the millisecond). */
const pass = async (ms: number) => void (await vi.advanceTimersByTimeAsync(ms));
const authsOf = (s: FakeEmberServer) => s.history.flatMap((x) => x.sent).filter((m) => m !== "ping" && m.t === "auth").length;

describe("a token's renewal and the device's clock (#699)", () => {
  it.each([
    ["right", 0],
    ["an hour ahead", HOUR],
    ["almost a lifetime ahead", 10 * MIN - 31 * S],
    ["a little less than half a lifetime ahead", 4 * MIN],
    ["an hour behind", -HOUR],
    ["a little behind", -MIN],
  ])("clock %s: a token of ten minutes is renewed before it ends, and not more than twice as often", async (_, off) => {
    ahead = off;
    const x = start(() => mint(10 * MIN));
    await until(() => x.now().status === "authenticated" && x.values.at(-1) === "ana");
    await pass(60 * MIN);
    // Every 9.5 minutes with a clock that is right.
    expect(x.asked.length).toBeGreaterThanOrEqual(6);
    expect(x.asked.length).toBeLessThanOrEqual(14);
    for (let i = 1; i < x.asked.length; i++) expect(x.asked[i]! - x.asked[i - 1]!).toBeLessThanOrEqual(9.5 * MIN + S);
    expect(x.seen.filter((s) => s.endsWith("*") || s === "refused")).toEqual([]);
    // (The first two: `watchAuth`, and the socket for its `hello`.)
    expect(authsOf(x.server)).toBe(x.asked.length - 2);
  });

  it.each([[60 * S, 29 * S], [60 * S, 40 * S], [60 * S, HOUR]])("short tokens (%i ms) and a clock %i ms ahead", async (life, off) => {
    ahead = off;
    const x = start(() => mint(life));
    await pass(10 * MIN);
    expect(x.asked.length).toBeLessThanOrEqual(10 * 4 + 1);
    expect(x.now()).toEqual({ status: "authenticated", refreshing: false });
  });

  it("the clock an hour ahead: HTTP calls go with the token there is", async () => {
    ahead = HOUR;
    const x = start(() => mint(10 * MIN));
    await until(() => x.values.at(-1) === "ana");
    const asked = x.asked.length;
    for (let i = 0; i < 5; i++) expect(await settled(x.c.query(me, {}, { transport: "http" }))).toBe("ana");
    expect(x.asked).toHaveLength(asked);
  });

  it("a token from a cache halfway through its life, on a clock that is right: renewed before it ends", async () => {
    const x = start(cached(4.5 * MIN));
    await until(() => x.values.at(-1) === "ana");
    await pass(4.9 * MIN);
    const asked = x.asked.length;
    await pass(0.2 * MIN);
    expect(x.asked).toHaveLength(asked + 1);
    await pass(9 * MIN);
    expect(x.asked).toHaveLength(asked + 1);
  });

  it("a first token from a cache near its end, clock right: renewed before it ends, and an outage of the source as it ends costs nothing", async () => {
    let down = false;
    const token = mint(10 * MIN, { age: 8 * MIN });
    const x = start(() => {
      if (down) throw new Error("no network");
      return claims(token).exp * S - serverNow() > 30 * S ? token : mint(10 * MIN);
    }, { onError: () => {} });
    await until(() => x.values.at(-1) === "ana");
    await pass(MIN + 29 * S);
    expect(authsOf(x.server)).toBe(0);
    await pass(2 * S);
    expect(authsOf(x.server)).toBe(1);
    down = true;
    await pass(40 * S);
    expect(claims(token).exp * S).toBeLessThan(serverNow());
    expect(x.now()).toEqual({ status: "authenticated", refreshing: false });
    expect(claims((x.c as unknown as { token: string }).token).exp * S).toBeGreaterThan(serverNow());
  });

  it.each([["an hour ahead", HOUR], ["an hour behind", -HOUR]])("a token from a cache near its end (clock %s): the server's refusal renews it", async (_, off) => {
    ahead = off;
    const x = start(cached(9 * MIN));
    await until(() => x.values.at(-1) === "ana");
    const asked = x.asked.length;
    await pass(MIN);
    // (Held past its `exp`: only the server can tell.)
    expect(x.asked).toHaveLength(asked);
    x.server.expireAuth(SHARD);
    await until(() => x.asked.length === asked + 1 && !x.now().refreshing);
    expect(x.now().status).toBe("authenticated");
    await pass(9 * MIN);
    expect(x.asked).toHaveLength(asked + 1);
    await expect(settled(x.c.mutation(send, { channel: "g", body: "1" }))).resolves.toBeTypeOf("string");
  });

  it("a later token near its end is held past it; refused, and the source has only that one: asked again with the backoff", async () => {
    let token = mint(10 * MIN);
    const x = start(() => token, { onError: () => {} });
    await until(() => x.values.at(-1) === "ana");
    token = mint(10 * MIN, { age: 9 * MIN });
    x.c.setAuth(() => {
      x.asked.push(Date.now());
      return token;
    });
    await until(() => authsOf(x.server) === 1);
    await pass(MIN + S);
    x.server.expireAuth(SHARD);
    await until(() => x.now().status === "refused");
    const from = x.asked.length;
    await pass(MIN);
    expect(x.asked.length - from).toBeGreaterThanOrEqual(3);
    expect(x.asked.length - from).toBeLessThanOrEqual(8);
    token = mint(10 * MIN);
    await pass(31 * S);
    expect(x.now()).toEqual({ status: "authenticated", refreshing: false });
    const then = x.asked.length;
    await pass(8.5 * MIN);
    expect(x.asked).toHaveLength(then);
  });

  it("clock an hour behind, refused long before its end and taken again: renewed on time all the same", async () => {
    ahead = -HOUR;
    const token = mint(10 * MIN);
    const x = start(() => token, { onError: () => {} });
    await pass(5 * MIN);
    x.server.expireAuth(SHARD);
    await until(() => x.now().status === "refused");
    await pass(4 * MIN);
    const asked = x.asked.length;
    await pass(MIN);
    expect(x.asked.length).toBeGreaterThan(asked);
  });

  it("the same token again does not start its life anew: not from the source, and not after `setAuth`", async () => {
    ahead = HOUR;
    const token = mint(10 * MIN);
    const x = start(() => token);
    await pass(5 * MIN);
    x.c.setAuth(() => {
      x.asked.push(Date.now());
      return token;
    });
    await pass(4 * MIN);
    const before = x.asked.length;
    await pass(MIN);
    expect(x.asked.length).toBeGreaterThan(before);
  });

  it.each([["right", 0], ["a minute behind", -MIN], ["a minute ahead", MIN]])("without `iat` the clock decides (%s)", async (_, off) => {
    ahead = off;
    const x = start(() => mint(10 * MIN, { iat: false }));
    await until(() => x.values.at(-1) === "ana");
    const asked = x.asked.length;
    await pass(9.5 * MIN - 10 * S - off);
    expect(x.asked).toHaveLength(asked);
    await pass(11 * S);
    expect(x.asked).toHaveLength(asked + 1);
  });

  it.each([["the session's start", () => 1_800_000_000 - 7 * 24 * 3_600], ["0", () => 0]])("`iat` is %s, and not when the token was made: renewed ahead of `exp`, by the clock", async (_, iat) => {
    const long = () => `h.${btoa(JSON.stringify({ sub: "ana", jti: ++minted, iat: iat(), exp: Math.floor(serverNow() / S) + 600 })).replace(/=+$/, "")}.sig`;
    const got: string[] = [];
    const x = start(() => {
      got.push(long());
      return got.at(-1)!;
    });
    await until(() => x.values.at(-1) === "ana");
    for (let i = 0; i < 6; i++) {
      const held = got.at(-1)!;
      await pass(claims(held).exp * S - Date.now() - 31 * S);
      expect(got.at(-1)).toBe(held);
      await pass(2 * S);
      expect(got.at(-1)).not.toBe(held);
    }
  });

  it.each([["the session's start", 1_799_000_000], ["0", 0]])("`iat` is %s, and the clock an hour ahead: renewed by the server's refusals, not without end", async (_, iat) => {
    ahead = HOUR;
    const x = start(() => `h.${btoa(JSON.stringify({ sub: "ana", jti: ++minted, iat, exp: Math.floor(serverNow() / S) + 600 })).replace(/=+$/, "")}.sig`);
    await until(() => x.values.at(-1) === "ana");
    for (let i = 1; i <= 3; i++) {
      await pass(10 * MIN);
      x.server.expireAuth(SHARD);
      await until(() => authsOf(x.server) === i);
    }
    expect(x.asked.length).toBeLessThanOrEqual(5);
    expect(x.now().status).toBe("authenticated");
  });

  it("the token ends while its renewal hangs: `watchAuth` says so, by the token's own life", async () => {
    ahead = HOUR;
    const token = mint(10 * MIN);
    const from = Date.now();
    const x = start(() => (Date.now() - from < MIN ? token : (new Promise<string>(() => {}) as unknown as string)));
    await pass(9.9 * MIN);
    expect(x.now().refreshing).toBe(false);
    await pass(0.2 * MIN);
    expect(x.seen.at(-1)).toBe("authenticated*");
  });
});

describe("tabs that share a socket, on a clock that is wrong (#699)", () => {
  function tab(browser: FakeBrowser, server: FakeEmberServer, source: () => string, opts: Partial<EmberClientOptions> = {}) {
    const t = browser.tab();
    const hub = hubLoadTracker(t.BroadcastChannel);
    const x = start(source, { ...opts, multiTab: { locks: t.locks, BroadcastChannel: hub.BroadcastChannel, lifecycle: false, openTimeoutMs: 2_000, clientIdTimeoutMs: 100 } }, server);
    hub.track(x.c);
    return x;
  }

  /** A user's first token goes by the clock: here a tab of theirs came and went, and the leader is another user's. */
  async function seenBefore(browser: FakeBrowser, server: FakeEmberServer): Promise<void> {
    const z = tab(browser, server, () => mint(10 * MIN, { sub: "zoe" }));
    await until(() => z.c.tabRole === "leader" && z.values.at(-1) === "zoe");
    const gone = tab(browser, server, () => mint(10 * MIN, { age: 9 * MIN }));
    await until(() => gone.values.at(-1) === "ana");
    gone.c.close();
    await until(() => server.open(SHARD).length === 1);
  }

  // (Almost a lifetime ahead: one renewal more, as the first token goes by the clock.)
  it.each([["right", 0, 5], ["an hour ahead", HOUR, 5], ["an hour behind", -HOUR, 5], ["almost a lifetime ahead", 9.9 * MIN, 6]])("clock %s: each tab gets its values and its writes run, over one socket, through the renewals", async (_, off, most) => {
    ahead = off;
    const browser = new FakeBrowser();
    const server = serverOf();
    const a = tab(browser, server, () => mint(10 * MIN));
    await until(() => a.c.tabRole === "leader");
    const b = tab(browser, server, () => mint(10 * MIN));
    await until(() => a.values.at(-1) === "ana" && b.values.at(-1) === "ana");
    await pass(30 * MIN);
    for (const x of [a, b]) {
      await expect(settled(x.c.mutation(send, { channel: "g", body: "1" }))).resolves.toBeTypeOf("string");
      expect(x.asked.length).toBeLessThanOrEqual(most);
      expect(x.now()).toEqual({ status: "authenticated", refreshing: false });
    }
    expect(server.open(SHARD)).toHaveLength(1);
  });

  it("a tab that brings a token already over, while another's is good: nothing until it has a new one", async () => {
    const browser = new FakeBrowser();
    const server = serverOf();
    const a = tab(browser, server, () => mint(10 * MIN));
    await until(() => a.c.tabRole === "leader" && a.values.at(-1) === "ana");
    let token = mint(10 * MIN, { age: HOUR });
    const b = tab(browser, server, () => token);
    await pass(5 * S);
    expect(b.values.filter((v) => v === "ana")).toEqual([]);
    token = mint(10 * MIN);
    await pass(31 * S);
    expect(b.values.at(-1)).toBe("ana");
  });

  const authTokens = (s: FakeEmberServer) => s.history.flatMap((x) => x.sent).flatMap((m) => (m !== "ping" && m.t === "auth" ? [m.token] : []));

  it("the shard says that the shared token ended: another tab's that ended before it is not sent", async () => {
    const browser = new FakeBrowser();
    const server = serverOf();
    await seenBefore(browser, server);
    const [old, older] = [mint(10 * MIN, { age: 9 * MIN }), mint(10 * MIN, { age: 9.5 * MIN })];
    const a = tab(browser, server, () => old, { onError: () => {} });
    await until(() => a.values.at(-1) === "ana");
    await pass(MIN + S);
    server.expireAuth(SHARD);
    await pass(S);
    const b = tab(browser, server, () => older);
    await pass(5 * S);
    expect(b.values.filter((v) => v === "ana")).toEqual([]);
    expect(authTokens(server)).not.toContain(older);
  });

  it("the shared token was revoked, not over: another tab's of the same time renews the socket", async () => {
    const browser = new FakeBrowser();
    const server = serverOf();
    const [other, revoked] = [mint(10 * MIN, { age: S }), mint(10 * MIN)];
    const a = tab(browser, server, () => revoked);
    await until(() => a.c.tabRole === "leader" && a.values.at(-1) === "ana");
    server.revokeSockets(SHARD);
    await pass(10);
    const b = tab(browser, server, () => other);
    await until(() => b.values.at(-1) === "ana");
    expect(authTokens(server)).toEqual([other]);
  });

  it("a tab joins with a later token: the socket ends with that one, for the tabs after it too", async () => {
    const browser = new FakeBrowser();
    const server = serverOf();
    // Each source answers when its tab starts; its renewals hang.
    const once = (token: string, from = Date.now()) => () => (Date.now() - from < S ? token : (new Promise<string>(() => {}) as unknown as string));
    const a = tab(browser, server, once(mint(10 * MIN, { age: 4 * MIN })));
    await until(() => a.c.tabRole === "leader" && a.values.at(-1) === "ana");
    const [third, second] = [mint(10 * MIN, { age: S }), mint(10 * MIN)];
    tab(browser, server, once(second));
    await until(() => authTokens(server).includes(second));
    await pass(7 * MIN);
    const c = tab(browser, server, once(third));
    await until(() => c.values.at(-1) === "ana");
  });

  /** A source that answers when its tab starts; its renewals hang. */
  const then = (token: string, from = Date.now()) => () => (Date.now() - from < S ? token : (new Promise<string>(() => {}) as unknown as string));

  it.each([["the first that the leader sees", false], ["not the first", true]])("clock right, tokens over half used (%s): another tab's fresh one does not make them last longer", async (_, other) => {
    const browser = new FakeBrowser();
    const server = serverOf();
    if (other) await seenBefore(browser, server);
    const [one, two] = [mint(10 * MIN, { age: 5.5 * MIN }), mint(10 * MIN, { age: 6 * MIN })];
    const a = tab(browser, server, then(one));
    await until(() => a.values.at(-1) === "ana");
    const b = tab(browser, server, then(two), { onError: () => {} });
    const seen: unknown[] = [];
    b.c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, (s) => seen.push(s.value));
    await until(() => seen.at(-1) === 0);
    await pass(MIN);
    const c = tab(browser, server, () => mint(10 * MIN));
    await until(() => c.values.at(-1) === "ana");
    const write = () => server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "1" });
    await pass(claims(two).exp * S - Date.now() - S);
    write();
    await pass(500);
    expect(seen.at(-1)).toBe(1);
    await pass(S);
    seen.length = 0;
    write();
    void b.c.mutation(send, { channel: "g", body: "late" }).catch(() => {});
    await pass(5 * MIN);
    expect(seen).toEqual([]);
    expect(server.rows(SHARD, "messages")).toHaveLength(2);
    // The others go on.
    await expect(settled(c.c.mutation(send, { channel: "g", body: "1" }))).resolves.toBeTypeOf("string");
  });

  it("the shared token is over and nobody said so yet; a tab brings a later one that is over too: only that tab is refused", async () => {
    const browser = new FakeBrowser();
    const server = serverOf();
    const a = tab(browser, server, then(mint(10 * MIN, { age: 5 * MIN })), { onError: () => {} });
    await until(() => a.c.tabRole === "leader" && a.values.at(-1) === "ana");
    const late = mint(10 * MIN, { age: 4 * MIN });
    await pass(7 * MIN);
    const before = a.seen.length;
    const b = tab(browser, server, then(late), { onError: () => {} });
    await pass(5 * S);
    expect(b.values.filter((v) => v === "ana")).toEqual([]);
    expect(authTokens(server)).toEqual([]);
    expect(a.seen.slice(before)).toEqual([]);
  });

  it("the session's start in `iat`, and another user's tab asks in between: a tab whose token is over gets and writes nothing", async () => {
    const browser = new FakeBrowser();
    const server = serverOf();
    const iat = Math.floor(serverNow() / S) - 3600;
    const zoe = async () => {
      const z = tab(browser, server, then(mint(10 * MIN, { sub: "zoe", iat: iat - 7 })), { onError: () => {} });
      await until(() => z.values.at(-1) === "zoe");
    };
    await zoe();
    const a = tab(browser, server, then(mint(10 * MIN, { age: 9 * MIN, iat })), { onError: () => {} });
    await until(() => a.values.at(-1) === "ana");
    await zoe();
    const old = mint(10 * MIN, { age: 8 * MIN, iat });
    const b = tab(browser, server, then(old), { onError: () => {} });
    const seen: unknown[] = [];
    b.c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, (s) => seen.push(s.value));
    await until(() => seen.at(-1) === 0);
    await zoe();
    const c = tab(browser, server, () => mint(10 * MIN, { iat }));
    await until(() => c.values.at(-1) === "ana");
    await pass(claims(old).exp * S - Date.now() + S);
    seen.length = 0;
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "1" });
    void b.c.mutation(send, { channel: "g", body: "late" }).catch(() => {});
    await pass(5 * MIN);
    expect(seen).toEqual([]);
    expect(server.rows(SHARD, "messages")).toHaveLength(1);
  });
});

describe("several frames were on their way as the token ended: what the shard says of the older one comes after the new one went (#699)", () => {
  const clocks: Array<[string, number]> = [["right", 0], ["a minute behind", -MIN], ["an hour behind", -HOUR], ["an hour ahead", HOUR]];
  const cases = [1, 2].flatMap((tabs) => clocks.flatMap(([name, off]) => [5, 15, 50].map((answers) => [tabs, name, off, answers] as const)));

  async function tabsOf(n: number, server: FakeEmberServer, source: () => string, opts: Partial<EmberClientOptions>) {
    const browser = new FakeBrowser();
    const WebSocket = slowSockets(server, 60);
    const all = Array.from({ length: n }, () => {
      if (n === 1) return start(source, { ...opts, WebSocket }, server);
      const t = browser.tab();
      const hub = hubLoadTracker(t.BroadcastChannel);
      const x = start(source, { ...opts, WebSocket, multiTab: { locks: t.locks, BroadcastChannel: hub.BroadcastChannel, lifecycle: false, openTimeoutMs: 2_000, clientIdTimeoutMs: 100 } }, server);
      hub.track(x.c);
      return x;
    });
    await until(() => all.every((x) => x.values.at(-1) === "ana"));
    return all;
  }

  it.each(cases)("%i tab(s), the clock %s, a source with a cache that answers in %3$i ms: every write runs, every value comes, nobody is refused", async (n, _, off, answers) => {
    ahead = off;
    const server = serverOf(true);
    let token = mint(10 * MIN, { age: 8 * MIN });
    const over = Date.now() + 2 * MIN;
    // (With a clock that is right the client renews in time, unless it is told to wait for the very end.)
    const source = () =>
      new Promise((r) => setTimeout(r, answers)).then(() => (claims(token).exp * S - serverNow() > (off ? 30 * S : 0) ? token : (token = mint(10 * MIN)))) as unknown as string;
    const all = await tabsOf(n, server, source, { onError: () => {}, ...(off ? {} : { refreshAuthBeforeExpiryMs: 0 }) });
    const counts = all.map((x) => {
      const seen = { last: undefined as unknown };
      x.c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, (s) => (seen.last = s.value));
      return seen;
    });
    await pass(over - Date.now() + 5);
    let [asked, ran] = [0, 0];
    const write = () => void all[asked++ % n]!.c.mutation(send, { channel: "g", body: "1" }).then(() => ran++, () => {});
    for (let i = 0; i < 6; i++) {
      write();
      await pass(40);
    }
    await pass(5 * S);
    for (let i = 0; i < 12; i++) {
      write();
      await pass(40 * S);
      expect([ran, ...counts.map((s) => s.last)]).toEqual([asked, ...all.map(() => asked)]);
      expect(all.map((x) => x.now().status)).toEqual(all.map(() => "authenticated"));
    }
  });

  it.each([1, 2])("%i tab(s): the new token's own end is believed, before anything else is answered and after", async (n) => {
    const server = serverOf();
    const all = await tabsOf(n, server, () => mint(10 * MIN), { onError: () => {} });
    // The first is over: a new one goes. So is that one, before the shard has answered anything after it; and the next
    // one, idle for a while.
    for (const written of [false, true, true]) {
      await pass(5 * S);
      const before = authsOf(server);
      server.expireAuth(SHARD);
      await until(() => authsOf(server) > before && server.open(SHARD)[0]!.identity?.exp === undefined);
      if (!written) continue;
      await pass(5 * S);
      expect(all.map((x) => x.now())).toEqual(all.map(() => ({ status: "authenticated", refreshing: false })));
      for (const x of all) await expect(settled(x.c.mutation(send, { channel: "g", body: "1" }))).resolves.toBeTypeOf("string");
    }
  });

  /** The client asks the shard whose end it spoke of. */
  const asks = (m: unknown) => m !== "ping" && (m as { t: string }).t === "sub" && (m as { fn: string }).fn === "$auth";

  it("asked, and the socket goes before the answer: the next socket's own token is believed over at once", async () => {
    const server = serverOf();
    const [x] = await tabsOf(1, server, () => mint(10 * MIN), { onError: () => {} });
    await pass(5 * S);
    server.expireAuth(SHARD);
    await until(() => authsOf(server) === 1 && server.open(SHARD)[0]!.identity?.exp === undefined);
    server.expireAuth(SHARD);
    await until(() => server.open(SHARD)[0]!.sent.some(asks));
    server.dropAll(SHARD);
    await until(() => server.open(SHARD)[0]?.identity);
    await pass(5 * S);
    server.expireAuth(SHARD);
    await until(() => server.open(SHARD)[0]!.identity?.exp === undefined);
    expect(server.open(SHARD)[0]!.sent.filter(asks)).toEqual([]);
    expect(x!.now().status).toBe("authenticated");
  });

  it("two tabs, revoked before the shard answered anything after the last `auth`: a fresh token is asked for", async () => {
    const server = serverOf();
    const fresh: unknown[] = [];
    const all = await tabsOf(2, server, () => mint(10 * MIN), { onError: () => {} });
    for (const x of all) x.c.setAuth((o) => (fresh.push(o?.fresh), mint(10 * MIN)));
    await pass(5 * S);
    server.expireAuth(SHARD);
    await until(() => authsOf(server) > 0 && server.open(SHARD)[0]!.identity?.exp === undefined);
    await pass(5 * S);
    expect(fresh).not.toContain(true);
    server.revokeSockets(SHARD);
    await until(() => fresh.includes(true));
    await until(() => server.open(SHARD)[0]!.identity?.exp === undefined);
  });

  it("two tabs, revoked with writes of both on their way, and sources that keep their token unless a fresh one is asked for: both go on", async () => {
    let [made, dead] = [0, 0];
    const numbers = new Map<string, number>();
    const next = () => {
      const token = mint(10 * MIN + S * ++made);
      return numbers.set(token, made), token;
    };
    const server = messagesServer({ verify: (t) => (numbers.get(t)! > dead ? { subject: claims(t).sub } : null), revoked: (t) => numbers.get(t)! <= dead });
    const all = await tabsOf(2, server, next, { onError: () => {} });
    const kept = all.map(next);
    all.forEach((x, i) => x.c.setAuth(({ fresh } = {}) => (fresh ? (kept[i] = next()) : kept[i]!)));
    await pass(5 * S);
    all.forEach((_, i) => (kept[i] = next()));
    // The shard has answered nothing after this renewal when it says that all was revoked.
    server.expireAuth(SHARD);
    await until(() => authsOf(server) > 0 && server.open(SHARD)[0]!.identity?.exp === undefined);
    await pass(5 * S);
    const writes = all.flatMap((x) => [1, 2].map(() => settled(x.c.mutation(send, { channel: "g", body: "1" }))));
    dead = made;
    server.revokeSockets(SHARD);
    for (const w of writes) await expect(w).resolves.toBeTypeOf("string");
    expect(all.map((x) => x.now())).toEqual(all.map(() => ({ status: "authenticated", refreshing: false })));
  });

  it.each([0, 20, 60, 100, 1000])("two tabs, every new token with the same `exp` (the session's end), revoked %i ms after a renewal, and sources that keep the one they have now: both go on", async (gap) => {
    let [made, dead] = [0, 0];
    const [first, later] = [mint(5 * MIN), mint(10 * MIN)].map((t) => t.split(".")[1]!);
    const next = (payload = later!) => `h.${payload}.${++made}`;
    const number = (t: string) => Number(t.split(".")[2]);
    const server = messagesServer({ verify: (t) => (number(t) > dead ? { subject: claims(t).sub } : null), revoked: (t) => number(t) <= dead });
    const kept: string[] = [];
    const all = await tabsOf(2, server, () => next(first), { onError: () => {} });
    const renew = () => all.forEach((_, i) => (kept[i] = next()));
    renew();
    all.forEach((x, i) => x.c.setAuth(() => kept[i]!));
    await until(() => authsOf(server) > 0 && server.open(SHARD)[0]!.identity?.exp === undefined);
    await pass(gap);
    const heard: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      for (const x of all) void x.c.mutation(send, { channel: "g", body: "1" }).then(() => heard.push("ran"), (e: EmberError) => heard.push(e.code));
      await pass(i < 6 ? 20 : 10 * S);
      if (i !== 1) continue;
      dead = made;
      renew();
      server.revokeSockets(SHARD);
    }
    expect(heard).toEqual(Array.from({ length: 24 }, () => "ran"));
    expect(all.map((x) => x.now())).toEqual(all.map(() => ({ status: "authenticated", refreshing: false })));
  });

  it.each([1, 2])("%i tab(s), revoked with several writes on their way: each asks for a fresh token once", async (n) => {
    let [made, dead] = [0, 0];
    const numbers = new Map<string, number>();
    const next = () => {
      const token = mint(10 * MIN + S * ++made);
      return numbers.set(token, made), token;
    };
    const server = messagesServer({ verify: (t) => (numbers.get(t)! > dead ? { subject: claims(t).sub } : null), revoked: (t) => numbers.get(t)! <= dead });
    const all = await tabsOf(n, server, next, { onError: () => {} });
    const fresh = all.map(() => 0);
    all.forEach((x, i) => x.c.setAuth((o) => (o?.fresh && fresh[i]!++, next())));
    await pass(5 * S);
    dead = made;
    server.revokeSockets(SHARD);
    const writes: Array<Promise<unknown>> = [];
    for (let i = 0; i < 6; i++) {
      for (const x of all) writes.push(settled(x.c.mutation(send, { channel: "g", body: "1" })));
      await pass(20);
    }
    for (const w of writes) await expect(w).resolves.toBeTypeOf("string");
    await pass(5 * S);
    expect(fresh).toEqual(all.map(() => 1));
  });

  it("a tab joins with a later token as the older one ends, its refusals still on their way: the later one holds", async () => {
    ahead = -MIN;
    const server = serverOf(true);
    const browser = new FakeBrowser();
    const WebSocket = slowSockets(server, 60);
    const join = (source: () => string) => {
      const t = browser.tab();
      const hub = hubLoadTracker(t.BroadcastChannel);
      const x = start(source, { onError: () => {}, WebSocket, multiTab: { locks: t.locks, BroadcastChannel: hub.BroadcastChannel, lifecycle: false, openTimeoutMs: 2_000, clientIdTimeoutMs: 100 } }, server);
      hub.track(x.c);
      return x;
    };
    const hangs = () => new Promise<string>(() => {}) as unknown as string;
    const first = mint(10 * MIN, { age: 8 * MIN });
    let asked = 0;
    const a = join(() => (asked++ < 2 ? first : hangs()));
    await until(() => a.values.at(-1) === "ana");
    await pass(2 * MIN + 5);
    // Refused as the other tab's `hello` renews the socket.
    for (let i = 0; i < 4; i++) {
      void a.c.mutation(send, { channel: "g", body: "1" }).catch(() => {});
      await pass(20);
    }
    const token = mint(10 * MIN);
    const b = join(() => token);
    await until(() => b.values.at(-1) === "ana");
    await pass(S);
    expect(b.now()).toEqual({ status: "authenticated", refreshing: false });
    await expect(settled(b.c.mutation(send, { channel: "g", body: "1" }))).resolves.toBeTypeOf("string");
  });
});
