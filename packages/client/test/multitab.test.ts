// Option `multiTab` (PR 4C-4d): one socket per shard for all tabs of an origin, through the tab that leads. Tabs here are
// clients with their own fake BroadcastChannel endpoints and Web Lock scopes (test/fake-tabs.ts) on one fake server.
//
// Simulated time (#266). Every test here except the one over the platform's own BroadcastChannel runs on fake
// `setTimeout`/`setInterval`/`Date` (test/sim-time.ts): `until` runs the simulation in order, so CPU load cannot reorder
// a BroadcastChannel hop and a hub timer, and a window in which something must not happen is `elapse(ms)`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeClient, messagesServer, SHARD, until as untilRealTime } from "./helpers.ts";
import { elapse, hubLoadTracker, settled, until, useRealTime, useSimulatedTime } from "./sim-time.ts";
import { FakeBrowser, FakeFunctionError, type FakeTab } from "../src/testing.ts";
import { multiTabSupported, unsafeRef, watchAuth, type EmberClientOptions, type QueryReference, type QuerySnapshot } from "../src/index.ts";
import { createMultiTab, multiTab, socketIdentityKey, type LockManagerLike, type MultiTabOptions } from "../src/multitab.ts";
import { encodeJson } from "@freecorps/ember-values";
import { MemoryPendingStorage } from "../src/storage.ts";
import { PROTOCOL_VERSION } from "../src/protocol.ts";
import type { WebSocketConstructor } from "../src/client.ts";
import type { FakeEmberServer, FakeSocket } from "../src/testing.ts";

const list = unsafeRef<"query">("messages:list");
const send = unsafeRef<"mutation">("messages:send");
const me = unsafeRef<"query">("users:me");
const whoCount = unsafeRef<"query">("who:count");

const jwt = (claims: Record<string, unknown>) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.sig`;
const payloadOf = (t: string) => JSON.parse(atob(t.split(".")[1]!)) as { sub: string; exp?: number };
/** JWT-like tokens for the fake server: `{sub, exp?}` (anything else: invalid). */
const verifyJwt = (t: string) => {
  try {
    const p = payloadOf(t);
    return p.sub ? { subject: p.sub, ...(p.exp ? { exp: p.exp } : {}) } : null;
  } catch {
    return null;
  }
};

const extraQueries = {
  "who:count": (db: { all(t: string): unknown[] }, _a: unknown, ctx: { identity: { subject: string } | null }) => `${ctx.identity?.subject ?? "anon"}:${db.all("messages").length}`,
};

interface Tab {
  tab: FakeTab;
  client: ReturnType<typeof makeClient>;
  /** Real sockets this tab opened (as the leader, or its own fallback). */
  sockets: FakeSocket[];
  /** The tab dies: locks freed, channels dead, its sockets dropped by the network. */
  crash(): void;
}

const open: Tab[] = [];
beforeEach(useSimulatedTime);
afterEach(() => {
  for (const t of open.splice(0)) t.client.close();
  useRealTime();
});

function tabClient(browser: FakeBrowser, server: FakeEmberServer, opts: Partial<EmberClientOptions> & { openTimeoutMs?: number; tabs?: Partial<MultiTabOptions>; holdNew?: boolean; plugin?: boolean } = {}): Tab {
  const tab = browser.tab();
  const sockets: FakeSocket[] = [];
  const Base = server.WebSocket;
  const WS = class extends Base {
    constructor(url: string) {
      super(url);
      sockets.push(this);
      if (opts.holdNew && sockets.length === 1) this.hold(); // the first socket's server frames wait for `release()`
    }
  };
  const { openTimeoutMs, tabs, holdNew: _hold, plugin, ...rest } = opts;
  const hub = hubLoadTracker(tab.BroadcastChannel);
  const mt: MultiTabOptions = { locks: tab.locks, BroadcastChannel: hub.BroadcastChannel, lifecycle: false, openTimeoutMs: openTimeoutMs ?? 2_000, clientIdTimeoutMs: 100, ...tabs };
  const client = makeClient(server, {
    WebSocket: WS,
    // The older option (a plain object: the hub is loaded with `import()`), or `multiTab()` of the subpath.
    multiTab: plugin ? multiTab(mt) : mt,
    ...rest,
  });
  hub.track(client);
  const t: Tab = {
    tab,
    client,
    sockets,
    crash: () => {
      tab.crash();
      for (const s of sockets) s.drop();
      client.close();
    },
  };
  open.push(t);
  return t;
}

function watch(client: Tab["client"], ref: QueryReference, args: Record<string, unknown> = {}) {
  const seen: QuerySnapshot[] = [];
  const off = client.subscribe(ref, args, {}, (s) => seen.push(s));
  return { seen, off, value: () => seen.at(-1)?.value, ok: () => seen.at(-1)?.status === "success" };
}

const shardSockets = (server: FakeEmberServer) => server.open(SHARD);
const sentOf = (ws: FakeSocket, t: string) => ws.sent.filter((m) => m !== "ping" && m.t === t);

/**
 * Counts the frames of type `t` other tabs posted to the leader of hub `name`, as seen by a tab of its own on the
 * leader's channel. It joined after the leader, so the leader got each message before it did, at the same instant.
 */
function toLeader(browser: FakeBrowser, name: string): (t: string) => number {
  const got: unknown[] = [];
  new (browser.tab().BroadcastChannel)(`ember-ws:${name}:leader`).addEventListener("message", (ev) => got.push(ev.data));
  return (t) =>
    got.filter((m) => {
      const x = m as { k?: unknown; data?: unknown };
      return x.k === "send" && typeof x.data === "string" && x.data.includes(`"t":"${t}"`);
    }).length;
}

describe("socketIdentityKey", () => {
  it("anonymous, opaque by string, a JWT by its claims apart from exp/iat/nbf/jti", () => {
    expect(socketIdentityKey(null)).toBe("anon");
    expect(socketIdentityKey(undefined)).toBe("anon");
    expect(socketIdentityKey("user:alice")).toBe("o:user:alice");
    expect(socketIdentityKey("user:alice")).not.toBe(socketIdentityKey("user:alice:2"));
    const a = jwt({ sub: "alice", org: "x", exp: 1, iat: 2, jti: "a" });
    expect(socketIdentityKey(a)).toBe(socketIdentityKey(jwt({ org: "x", sub: "alice", exp: 9, nbf: 3, jti: "b" })));
    expect(socketIdentityKey(a)).not.toBe(socketIdentityKey(jwt({ sub: "alice", org: "y", exp: 1 })));
    expect(socketIdentityKey(a)).not.toBe(socketIdentityKey(jwt({ sub: "alice", org: "x", iss: "other", exp: 1 })));
    expect(socketIdentityKey(a)).not.toBe(socketIdentityKey(jwt({ sub: "bob", org: "x", exp: 1 })));
  });

  it("a claim named __proto__ is a claim like any other (two identities never share a key)", () => {
    // Written as JSON: an object literal's `__proto__` would set the prototype instead of making a claim.
    const raw = (json: string) => `h.${btoa(json).replace(/=+$/, "")}.sig`;
    const x = raw('{"sub":"alice","__proto__":"x","exp":1}');
    expect(socketIdentityKey(x)).not.toBe(socketIdentityKey(raw('{"sub":"alice","__proto__":"y","exp":1}')));
    expect(socketIdentityKey(x)).not.toBe(socketIdentityKey(raw('{"sub":"alice","exp":1}')));
    expect(socketIdentityKey(raw('{"sub":"alice","__proto__":{"admin":true}}'))).not.toBe(socketIdentityKey(raw('{"sub":"alice"}')));
    // Only the timing claims are left out.
    expect(socketIdentityKey(x)).toBe(socketIdentityKey(raw('{"exp":9,"__proto__":"x","sub":"alice"}')));
  });
});

describe("multiTab: one socket per shard for every tab", () => {
  it("elects a leader; followers subscribe and mutate through its socket; one clientId; exactly one execution", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const c = tabClient(browser, server);
    await until(() => b.client.tabRole === "follower" && c.client.tabRole === "follower");
    const ws = [a, b, c].map((t) => watch(t.client, list, { channel: "g" }));
    await until(() => ws.every((w) => w.ok()));
    expect(shardSockets(server)).toHaveLength(1);
    expect(b.sockets).toHaveLength(0);
    expect(c.sockets).toHaveLength(0);
    // The same query in three tabs: one subscription on the shard.
    expect(server.subscriptionCount(SHARD)).toBe(1);
    // Tabs without a stored clientId took the leader's: a mutation's dedup key does not depend on the socket.
    await settled(Promise.all([a.client.ready(), b.client.ready(), c.client.ready()]));
    expect(b.client.clientId).toBe(a.client.clientId);
    expect(c.client.clientId).toBe(a.client.clientId);

    await expect(settled(b.client.mutation(send, { channel: "g", body: "from b" }))).resolves.toBeTypeOf("string");
    await expect(settled(c.client.mutation(send, { channel: "g", body: "from c" }))).resolves.toBeTypeOf("string");
    await until(() => ws.every((w) => (w.value() as string[] | undefined)?.length === 2));
    expect(server.executions).toBe(2);
    expect(shardSockets(server)).toHaveLength(1);
  });

  it("a follower's unsubscribe leaves the shared socket; the other tabs keep theirs", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "h" });
    await until(() => wa.ok() && wb.ok());
    expect(server.subscriptionCount(SHARD)).toBe(2);
    wb.off();
    await until(() => server.subscriptionCount(SHARD) === 1);
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "still live" });
    await until(() => (wa.value() as string[]).includes("still live"));
  });

  it("works with features batch, ident, ack and query (array frames, acks and one-shot `q` routed)", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ident: true, ack: true, query: true });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    await settled(Promise.all([b.client.mutation(send, { channel: "g", body: "1" }), b.client.mutation(send, { channel: "g", body: "2" })]));
    await until(() => (wa.value() as string[]).length === 2 && (wb.value() as string[]).length === 2);
    // One-shot over the socket (feature "query"): `q` with a rewritten qid, its `qres` routed back.
    await expect(settled(b.client.query(list, { channel: "g" }))).resolves.toEqual(["1", "2"]);
    const ws = shardSockets(server);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.batchesIn).toBeGreaterThan(0);
    expect(sentOf(ws[0]!, "q")).toHaveLength(1);
    // The follower's acks reach the shard on the shared socket (they go before the socket closes).
    b.client.close();
    await until(() => sentOf(ws[0]!, "ack").length > 0);
    expect(server.httpRequests.filter((r) => r.path === "/api/query")).toHaveLength(0);
  });

  it("a tab signed in as someone else gets a socket of its own; same identity shares", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server, { auth: () => "user:alice" });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { auth: () => "user:bob" });
    const c = tabClient(browser, server, { auth: () => "user:alice" });
    const d = tabClient(browser, server);
    const w = [a, b, c, d].map((t) => watch(t.client, me));
    await until(() => w.every((x) => x.ok()));
    expect(w.map((x) => x.value())).toEqual(["alice", "bob", "alice", null]);
    const ids = shardSockets(server)
      .map((s) => s.identity?.subject ?? "anon")
      .sort();
    expect(ids).toEqual(["alice", "anon", "bob"]);
    // Every value a tab ever saw was its own identity's.
    expect(w[0]!.seen.every((s) => s.value === undefined || s.value === "alice")).toBe(true);
    expect(w[1]!.seen.every((s) => s.value === undefined || s.value === "bob")).toBe(true);
    expect(w[3]!.seen.every((s) => s.value === undefined || s.value === null)).toBe(true);
  });

  it("claims split groups: same subject, another org claim → another socket", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ verify: verifyJwt });
    const a = tabClient(browser, server, { auth: () => jwt({ sub: "alice", org: "x" }) });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { auth: () => jwt({ sub: "alice", org: "y" }) });
    const c = tabClient(browser, server, { auth: () => jwt({ sub: "alice", org: "x" }) });
    const w = [a, b, c].map((t) => watch(t.client, me));
    await until(() => w.every((x) => x.ok()));
    expect(shardSockets(server)).toHaveLength(2);
  });

  it("setAuth in one tab: it moves to a socket of the new identity, never sees the old one's values after, and the others never see an auth frame", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ queries: extraQueries });
    const a = tabClient(browser, server, { auth: () => "user:alice" });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { auth: () => "user:alice" });
    const wa = watch(a.client, whoCount);
    const wb = watch(b.client, whoCount);
    await until(() => wa.value() === "alice:0" && wb.value() === "alice:0");
    const shared = shardSockets(server)[0]!;
    // A commit's patch for both tabs is in flight on the shared socket when b switches account.
    shared.hold();
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "x" }, { subject: "alice" });
    await elapse(5);
    const from = wb.seen.length;
    b.client.setAuth(() => "user:bob");
    await elapse(5);
    shared.release();
    await until(() => wb.value() === "bob:1");
    await until(() => wa.value() === "alice:1");
    // After setAuth, b only ever showed loading or bob's values.
    expect(wb.seen.slice(from).every((s) => s.value === undefined || String(s.value).startsWith("bob:"))).toBe(true);
    // The shared alice socket never carried b's sign-in.
    expect(sentOf(shared, "auth")).toHaveLength(0);
    expect(shared.identity?.subject).toBe("alice");
    const bob = shardSockets(server).find((s) => s.identity?.subject === "bob");
    expect(bob).toBeDefined();
    // b's new socket is the leader's too (a group of its own), not a direct one.
    expect(b.sockets).toHaveLength(0);
    // Signing out in a: its socket moves to an anonymous one; b stays bob.
    a.client.setAuth(undefined);
    await until(() => wa.value() === "anon:1");
    expect(wb.value()).toBe("bob:1");
    expect(wa.seen.slice(wa.seen.findIndex((s) => s.value === "anon:1")).every((s) => s.value === "anon:1" || s.value === undefined)).toBe(true);
  });

  it("a renewal of the same identity (later exp) renews the shared socket in place; authExpired goes to every tab and recovers", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ verify: verifyJwt });
    const now = Math.floor(Date.now() / 1000);
    let aExp = now + 1000;
    let bExp = now + 2000;
    const a = tabClient(browser, server, { auth: () => jwt({ sub: "alice", exp: aExp }), refreshAuthBeforeExpiryMs: false });
    await until(() => a.client.tabRole === "leader");
    const wa = watch(a.client, list, { channel: "g" });
    await until(() => wa.ok());
    const b = tabClient(browser, server, { auth: () => jwt({ sub: "alice", exp: bExp }), refreshAuthBeforeExpiryMs: false });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wb.ok());
    const shared = shardSockets(server);
    expect(shared).toHaveLength(1);
    // b's hello token expires later: it went to the shared socket as a renewal.
    await until(() => sentOf(shared[0]!, "auth").length === 1);
    expect(shared[0]!.identity).toMatchObject({ subject: "alice", exp: bExp });

    aExp = now + 3000;
    bExp = now + 4000;
    server.expireAuth(SHARD);
    await until(() => sentOf(shared[0]!, "auth").length >= 2);
    await settled(b.client.mutation(send, { channel: "g", body: "after" }));
    await until(() => (wa.value() as string[]).includes("after") && (wb.value() as string[]).includes("after"));
    expect(shardSockets(server)).toHaveLength(1);
  });

  it("the leader closes: a follower takes over, its subscriptions come back on the new leader's socket", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const c = tabClient(browser, server);
    const wb = watch(b.client, list, { channel: "g" });
    const wc = watch(c.client, list, { channel: "g" });
    await until(() => wb.ok() && wc.ok());
    a.client.close();
    await until(() => b.client.tabRole === "leader" || c.client.tabRole === "leader");
    await until(() => shardSockets(server).length === 1 && server.subscriptionCount(SHARD) === 1);
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "after handover" });
    await until(() => (wb.value() as string[]).includes("after handover") && (wc.value() as string[]).includes("after handover"));
    expect(shardSockets(server)).toHaveLength(1);
  });

  it("the leader crashes before the shard saw a follower's mutation: it is resent through the next leader and runs once", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wb.ok());
    const shared = shardSockets(server)[0]!;
    shared.holdIncoming();
    const p = b.client.mutation(send, { channel: "g", body: "survives" });
    await until(() => (shared.heldIncoming ?? []).some((f) => f.includes('"mut"')));
    a.crash();
    await until(() => b.client.tabRole === "leader");
    await expect(settled(p)).resolves.toBeTypeOf("string");
    await until(() => (wb.value() as string[]).includes("survives"));
    expect(server.executions).toBe(1);
    expect(b.client.connectionState().pendingMutations).toBe(0);
  });

  it("the leader crashes after the shard ran it but before its answer: the resend is a dedup hit (no second execution)", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const c = tabClient(browser, server);
    const wb = watch(b.client, list, { channel: "g" });
    const wc = watch(c.client, list, { channel: "g" });
    await until(() => wb.ok() && wc.ok());
    const shared = shardSockets(server)[0]!;
    shared.hold();
    const results: unknown[] = [];
    const p = b.client.mutation(send, { channel: "g", body: "once" }).then((v) => results.push(v));
    await until(() => server.executions === 1);
    const firstId = server.rows(SHARD, "messages")[0]!._id;
    a.crash();
    await settled(p);
    expect(results).toEqual([firstId]);
    await until(() => (wb.value() as string[]).includes("once") && (wc.value() as string[]).includes("once"));
    await elapse(20);
    expect(server.executions).toBe(1);
    expect(server.rows(SHARD, "messages")).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(shardSockets(server)).toHaveLength(1);
  });

  it("a follower tab that dies: the leader learns it from the tab's lock and drops its subscriptions", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "h" });
    await until(() => wa.ok() && wb.ok());
    expect(server.subscriptionCount(SHARD)).toBe(2);
    b.tab.crash(); // no code of b runs any more
    await until(() => server.subscriptionCount(SHARD) === 1);
    expect(shardSockets(server)).toHaveLength(1);
  });

  it("a frozen leader: a new tab's socket falls back to its own after openTimeoutMs", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const wa = watch(a.client, list, { channel: "g" });
    await until(() => wa.ok());
    a.tab.freeze();
    const b = tabClient(browser, server, { openTimeoutMs: 50 });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wb.ok());
    expect(b.client.tabRole).toBe("follower");
    expect(b.sockets).toHaveLength(1);
    expect(shardSockets(server)).toHaveLength(2);
    await settled(b.client.mutation(send, { channel: "g", body: "direct" }));
    await until(() => (wb.value() as string[]).includes("direct"));
  });

  it("multiTab() of @freecorps/ember-client/multitab: the hub is built with the client (no import()), same sharing", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server, { plugin: true });
    // Built in the constructor: its role is the hub's own from the start.
    expect(a.client.tabRole).toBe("starting");
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { plugin: true });
    const c = tabClient(browser, server); // the older option, in the same origin
    await until(() => b.client.tabRole === "follower" && c.client.tabRole === "follower");
    const ws = [a, b, c].map((t) => watch(t.client, list, { channel: "g" }));
    await until(() => ws.every((w) => w.ok()));
    expect(shardSockets(server)).toHaveLength(1);
    expect(b.sockets).toHaveLength(0);
    const off = makeClient(server, { multiTab: multiTab({ locks: null }) });
    expect(off.tabRole).toBeNull();
    off.close();
  });

  it("without Web Locks or BroadcastChannel: nothing changes (a socket per client)", async () => {
    const server = messagesServer();
    const a = makeClient(server, { multiTab: { locks: null } });
    const b = makeClient(server, { multiTab: { BroadcastChannel: null } });
    const c = makeClient(server, { multiTab: { locks: null, BroadcastChannel: null } });
    expect([a.tabRole, b.tabRole, c.tabRole]).toEqual([null, null, null]);
    expect(multiTabSupported({ locks: null })).toBe(false);
    const w = [a, b, c].map((cl) => watch(cl, list, { channel: "g" }));
    await until(() => w.every((x) => x.ok()));
    expect(shardSockets(server)).toHaveLength(3);
    for (const cl of [a, b, c]) cl.close();
  });

  it("a server without feature batch: pipelined array frames get the shard's refusal, the client resends one by one", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: false });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const errors: string[] = [];
    const c = tabClient(browser, server, { onError: (e) => errors.push(e.code) });
    const ws = [a, b, c].flatMap((t) => [watch(t.client, list, { channel: "g" }), watch(t.client, list, { channel: "h" })]);
    await until(() => ws.every((w) => w.ok()));
    expect(shardSockets(server)).toHaveLength(1);
    // Two queries in three tabs: two subscriptions on the shard.
    expect(server.subscriptionCount(SHARD)).toBe(2);
    expect(errors).toEqual([]);
  });
});

const docs = unsafeRef<"query">("messages:docs");
const boom = unsafeRef<"query">("boom:query");
const flaky = unsafeRef<"query">("flaky:query");
/** Documents (rowdiff patches: the leader applies the same diffs as the clients to the value it keeps). */
const docQueries = { "messages:docs": (db: { where(t: string, f: string, v: unknown): unknown[] }, { channel }: Record<string, unknown>) => db.where("messages", "channel", channel) };
const bodies = (v: unknown) => ((v as Array<{ body: string }> | undefined) ?? []).map((d) => d.body);

describe("multiTab: tabs share one subscription per query", () => {
  it("N tabs on one query: one sub on the shard; leaving decrements, the last one unsubscribes; a new tab gets the value at once", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ident: true, queries: docQueries });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const c = tabClient(browser, server);
    await until(() => b.client.tabRole === "follower" && c.client.tabRole === "follower");
    const wa = watch(a.client, docs, { channel: "g" });
    const wb = watch(b.client, docs, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    const [ws] = shardSockets(server);
    expect(sentOf(ws!, "sub")).toHaveLength(1);
    expect(server.subscriptionCount(SHARD)).toBe(1);

    // Patches (row diffs) reach every tab; the leader's copy follows them.
    await settled(b.client.mutation(send, { channel: "g", body: "1" }));
    await settled(a.client.mutation(send, { channel: "g", body: "2" }));
    await until(() => bodies(wa.value()).length === 2 && bodies(wb.value()).length === 2);
    expect(ws!.received.some((m) => m !== "pong" && m.t === "patch" && m.changes.some((ch) => ch.diff))).toBe(true);

    // A third tab: answered by the leader from that copy, while nothing comes from the shard.
    ws!.hold();
    const wc = watch(c.client, docs, { channel: "g" });
    await until(() => wc.ok());
    expect(bodies(wc.value())).toEqual(["1", "2"]);
    expect(sentOf(ws!, "sub")).toHaveLength(1);
    ws!.release();
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "3" });
    await until(() => [wa, wb, wc].every((w) => bodies(w.value()).join() === "1,2,3"));

    // Ref-counted: the shard keeps it until the last tab leaves.
    wb.off();
    wa.off();
    await elapse(10);
    expect(sentOf(ws!, "unsub")).toHaveLength(0);
    expect(server.subscriptionCount(SHARD)).toBe(1);
    wc.off();
    await until(() => server.subscriptionCount(SHARD) === 0);
    expect(sentOf(ws!, "unsub")).toHaveLength(1);
    // Other args: a subscription of their own.
    const wg = watch(a.client, docs, { channel: "g" });
    const wh = watch(b.client, docs, { channel: "h" });
    await until(() => wg.ok() && wh.ok());
    expect(server.subscriptionCount(SHARD)).toBe(2);
  });

  it("a tab that subscribes while the first answer is on its way waits for it (one sub); a failing query is not answered from the leader", async () => {
    const browser = new FakeBrowser();
    let failing = true;
    const server = messagesServer({
      batch: true,
      ident: true,
      queries: {
        "flaky:query": () => {
          if (failing) throw new FakeFunctionError("down", "not yet");
          return "up";
        },
      },
    });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    await until(() => b.client.tabRole === "follower");
    // Same turn of the leader: both `sub`s reach it before the shard answers.
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    const [ws] = shardSockets(server);
    expect(sentOf(ws!, "sub")).toHaveLength(1);

    // A shared query failing now: a later tab's `sub` goes to the shard (which runs it again), never the leader's
    // retained error, so a failure that cleared meanwhile is not kept.
    const ea = watch(a.client, boom);
    await until(() => ea.seen.at(-1)?.status === "error");
    const eb = watch(b.client, boom);
    await until(() => eb.seen.at(-1)?.status === "error");
    expect(eb.seen.at(-1)!.error?.code).toBe("nope");
    expect(sentOf(ws!, "sub")).toHaveLength(3);
    const fa = watch(a.client, flaky);
    await until(() => fa.seen.at(-1)?.status === "error");
    failing = false;
    const fb = watch(b.client, flaky);
    await until(() => fb.seen.at(-1)?.status === "success");
    expect(fb.value()).toBe("up");
  });

  it("a diff after an error of the shared subscription: every tab asks for the whole value, and a tab that comes later gets the right one", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ident: true, queries: docQueries });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const [b, c] = [tabClient(browser, server), tabClient(browser, server)];
    await until(() => b.client.tabRole === "follower" && c.client.tabRole === "follower");
    const [wa, wb] = [a, b].map((t) => watch(t.client, docs, { channel: "g" })) as [ReturnType<typeof watch>, ReturnType<typeof watch>];
    await until(() => wa.ok() && wb.ok());
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "1" });
    await until(() => [wa, wb].every((w) => bodies(w.value()).join() === "1"));
    const [ws] = shardSockets(server);
    // The shard failed it on this write, and has forgotten that since (a hibernation): it diffs from the current value.
    ws!.hold();
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "2" });
    await until(() => ws!.held!.length > 0);
    ws!.held!.splice(0, ws!.held!.length, encodeJson({ t: "err", code: "internal", message: "internal error", qid: (sentOf(ws!, "sub")[0] as { qid: string }).qid }));
    ws!.release();
    await until(() => [wa, wb].every((w) => w.seen.at(-1)?.status === "error"));
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "3" });
    const wc = watch(c.client, docs, { channel: "g" });
    await until(() => [wa, wb, wc].every((w) => w.ok() && bodies(w.value()).join() === "1,2,3"));
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "4" });
    await until(() => [wa, wb, wc].every((w) => bodies(w.value()).join() === "1,2,3,4"));
    // Never a list with a hole.
    for (const w of [wa, wb, wc]) for (const x of w.seen) if (x.value) expect("1,2,3,4").toMatch(new RegExp(`^${bodies(x.value).join()}`));
  });

  it("after a leader handover each tab resumes: one sub with resume; the other tab's resume is answered unchanged by the leader", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ident: true, queries: docQueries });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server);
    const c = tabClient(browser, server);
    const wb = watch(b.client, docs, { channel: "g" });
    const wc = watch(c.client, docs, { channel: "g" });
    await until(() => wb.ok() && wc.ok());
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "before" });
    await until(() => bodies(wb.value()).length === 1 && bodies(wc.value()).length === 1);
    a.client.close();
    await until(() => b.client.tabRole === "leader" || c.client.tabRole === "leader");
    await until(() => shardSockets(server).length === 1 && server.subscriptionCount(SHARD) === 1);
    const [ws] = shardSockets(server);
    // Both tabs are back on the new leader's socket.
    await until(() => b.client.connectionState().shards[SHARD] === "open" && c.client.connectionState().shards[SHARD] === "open");
    await elapse(20);
    expect(sentOf(ws!, "sub")).toHaveLength(1);
    const sub = sentOf(ws!, "sub")[0] as { resume?: unknown };
    expect(sub.resume).toBeDefined();
    // Both kept their value (the shard sent no snapshot: unchanged), and follow the next change.
    expect(ws!.received.filter((m) => m !== "pong" && m.t === "snap" && m.value !== undefined)).toHaveLength(0);
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "after" });
    await until(() => bodies(wb.value()).join() === "before,after" && bodies(wc.value()).join() === "before,after");

    // The leader holds no value (the shard only said `unchanged`): a new tab without one subscribes on its own.
    const d = tabClient(browser, server);
    const wd = watch(d.client, docs, { channel: "g" });
    await until(() => wd.ok());
    expect(bodies(wd.value())).toEqual(["before", "after"]);
    expect(sentOf(ws!, "sub")).toHaveLength(2);
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "last" });
    await until(() => [wb, wc, wd].every((w) => bodies(w.value()).at(-1) === "last"));
  });

  it("the leader's own tab talks to it in-process: no BroadcastChannel message for its frames", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ident: true });
    const a = tabClient(browser, server);
    await until(() => a.client.tabRole === "leader");
    await elapse(10);
    const posted = browser.posted;
    const wa = watch(a.client, list, { channel: "g" });
    await until(() => wa.ok());
    await settled(a.client.mutation(send, { channel: "g", body: "x" }));
    await until(() => (wa.value() as string[]).includes("x"));
    expect(browser.posted).toBe(posted);
    // A follower still goes over the channel.
    const b = tabClient(browser, server);
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wb.ok());
    expect(browser.posted).toBeGreaterThan(posted);
  });
});

describe("multiTab over the platform's own BroadcastChannel and Web Locks (Node 24 has both)", () => {
  it.skipIf(!multiTabSupported())("two clients share one socket; the leader closes and the other takes over", async () => {
    // Real BroadcastChannel messages travel on the event loop, not on timers: this one runs on wall-clock time.
    vi.useRealTimers();
    const until = untilRealTime;
    const server = messagesServer();
    const name = `real-${Math.random()}`;
    const a = makeClient(server, { multiTab: { name, lifecycle: false } });
    await until(() => a.tabRole === "leader");
    const b = makeClient(server, { multiTab: { name, lifecycle: false } });
    await until(() => b.tabRole === "follower");
    const wa = watch(a, list, { channel: "g" });
    const wb = watch(b, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    expect(shardSockets(server)).toHaveLength(1);
    await b.mutation(send, { channel: "g", body: "real" });
    await until(() => (wa.value() as string[]).includes("real"));
    a.close();
    await until(() => b.tabRole === "leader");
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "after" });
    await until(() => (wb.value() as string[]).includes("after"));
    expect(shardSockets(server)).toHaveLength(1);
    expect(server.executions).toBe(2); // b's mutation once, and the direct one
    b.close();
  });
});

describe("multiTab heartbeats", () => {
  it("the leader answers a follower's ping; a silent shared socket is closed by the leader's heartbeat and every tab reconnects", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const heartbeat = { intervalMs: 40, timeoutMs: 40 };
    const a = tabClient(browser, server, { heartbeat });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { heartbeat });
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    const first = shardSockets(server)[0]!;
    // Quiet for a while: the tabs' pings are answered by the leader (no reconnect), the leader pings the shard.
    await elapse(150);
    expect(shardSockets(server)).toEqual([first]);
    expect(first.sent.filter((m) => m === "ping").length).toBeGreaterThan(0);
    // Half-open shared socket: no pong. The leader closes it; both tabs reconnect onto a new shared socket.
    first.silent = true;
    await until(() => shardSockets(server).length === 1 && shardSockets(server)[0] !== first, 3000);
    server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "back" });
    await until(() => (wa.value() as string[]).includes("back") && (wb.value() as string[]).includes("back"), 3000);
  });
  it("RUM does not take the leader's local pong for a shard round trip (no rtt through a shared socket)", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ colo: "GRU" });
    const bodies: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith("/api/_ember/rum")) {
        bodies.push(String(init?.body));
        return new Response(null, { status: 204 });
      }
      return server.fetch(input, init);
    }) as typeof globalThis.fetch;
    const opts = { heartbeat: { intervalMs: 20, timeoutMs: 1000 }, fetch, rum: { sampleRate: 1 }, random: () => 0 };
    const a = tabClient(browser, server, opts);
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, opts);
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    // Both tabs' clients ping through the leader (which answers them itself) for a while.
    await elapse(120);
    b.client.close();
    a.client.close();
    await until(() => bodies.length >= 2);
    const metrics = bodies.flatMap((b) => (JSON.parse(b) as { h: Array<{ m: string }> }).h.map((x) => x.m));
    expect(metrics).toContain("connect");
    expect(metrics).not.toContain("rtt");
  });

  it("a colo the shard learns after ready reaches the tabs that join the shared socket later (in their ready)", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer(); // its ready carries no colo
    const bodies: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith("/api/_ember/rum")) {
        bodies.push(String(init?.body));
        return new Response(null, { status: 204 });
      }
      return server.fetch(input, init);
    }) as typeof globalThis.fetch;
    const opts = { fetch, rum: { sampleRate: 1 }, random: () => 0 };
    const a = tabClient(browser, server, opts);
    await until(() => a.client.tabRole === "leader");
    const wa = watch(a.client, list, { channel: "g" });
    await until(() => wa.ok());
    // The probe answered after ready: the shard tells the socket where it runs.
    shardSockets(server)[0]!.deliver(JSON.stringify({ t: "colo", colo: "GRU" }));
    await elapse(5);
    const b = tabClient(browser, server, opts);
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wb.ok());
    await settled(b.client.mutation(send, { channel: "g", body: "x" }, { shard: SHARD }));
    b.client.close();
    await until(() => bodies.length >= 1);
    const h = (JSON.parse(bodies[0]!) as { h: Array<{ m: string; c: string }> }).h;
    expect(h.find((x) => x.m === "ack")?.c).toBe("GRU");
  });
});

/** A hub that never leads (its lock is never granted), with a leader played by the test: frames are seen one by one. */
function manualHub(name = `n${Math.random()}`) {
  const browser = new FakeBrowser();
  const tab = browser.tab();
  const L = browser.tab();
  const E = "ember-ws/1";
  let inbox: { emit(d: unknown): void } | null = null;
  let onPost: ((m: Record<string, unknown>) => void) | null = null;
  const BC = class extends tab.BroadcastChannel {
    constructor(n: string) {
      super(n);
      if (n.includes(":tab:")) inbox = this as unknown as { emit(d: unknown): void };
    }
    override postMessage(m: unknown): void {
      onPost?.(m as Record<string, unknown>);
      super.postMessage(m);
    }
  };
  const locks: LockManagerLike = {
    request: ((_n: string, a: unknown, b?: unknown) => {
      const opts = (typeof a === "function" ? {} : a) as { ifAvailable?: boolean };
      const cb = (typeof a === "function" ? a : b) as (l: unknown) => unknown;
      return opts.ifAvailable ? Promise.resolve().then(() => cb(null)) : new Promise(() => undefined);
    }) as LockManagerLike["request"],
  };
  const NoWS = class {
    constructor() {
      throw new Error("no direct sockets here");
    }
  } as unknown as WebSocketConstructor;
  const hub = createMultiTab({ name, locks, BroadcastChannel: BC, lifecycle: false, openTimeoutMs: 60_000, WebSocket: NoWS, heartbeat: false })!;
  const ctl = new L.BroadcastChannel(`ember-ws:${name}`);
  const toLeader = new L.BroadcastChannel(`ember-ws:${name}:leader`);
  const toTab = new L.BroadcastChannel(`ember-ws:${name}:tab:${hub.id}`);
  const opens: string[] = [];
  toLeader.addEventListener("message", (ev) => {
    const m = ev.data as { k: string; vid: string };
    if (m.k === "open") opens.push(m.vid);
  });
  return {
    hub,
    E,
    opens,
    announce: (lid: string) => ctl.postMessage({ e: E, k: "leader", lid }),
    opened: (vid: string, lid: string) => toTab.postMessage({ e: E, k: "opened", vid, lid }),
    closed: (vid: string, lid: string) => toTab.postMessage({ e: E, k: "closed", vid, lid, code: 4100, reason: "x" }),
    /** Delivered synchronously to the hub's inbox (as if it were already queued when the hub posts). */
    injectNow: (m: unknown) => inbox!.emit(m),
    onPost: (f: typeof onPost) => (onPost = f),
    WS: hub.socketConstructor(),
  };
}

describe("multiTab: identity, expiry and routing guarantees", () => {
  it("an auth for another identity closes the virtual socket before anything is posted: nothing of the old identity is handed over after", async () => {
    const h = manualHub();
    const ws = new h.WS("wss://x/s");
    const got: unknown[] = [];
    ws.onmessage = (e) => got.push(e.data);
    await until(() => h.opens.length === 1);
    h.opened(h.opens[0]!, "L1");
    await until(() => ws.readyState === 1);
    ws.send(JSON.stringify({ t: "hello", clientId: "c", token: "user:alice" }));
    const states: number[] = [];
    h.onPost((m) => {
      if (m.k !== "send" && m.k !== "close") return;
      states.push(ws.readyState);
      // A frame computed for alice, handed to the tab at the moment of each post.
      h.injectNow({ e: h.E, k: "msg", vid: h.opens[0], lid: "L1", data: '{"t":"snap","qid":1,"version":1,"value":"alice-only"}' });
    });
    ws.send(JSON.stringify([{ t: "unsub", qid: 1 }, { t: "auth", token: "user:bob" }]));
    expect(states).toEqual([3, 3]); // closed already at the first post (the unsub before the auth, then `close`)
    expect(got).toEqual([]);
    h.hub.close();
  });

  it("opened / msg / closed are only taken from the current leader", async () => {
    const h = manualHub();
    h.announce("L2");
    await elapse(5);
    const ws = new h.WS("wss://x/s");
    const got: unknown[] = [];
    ws.onmessage = (e) => got.push(e.data);
    await until(() => h.opens.length >= 1);
    const vid = h.opens[0]!;
    h.opened(vid, "L1"); // late answer of a leader that is gone
    await elapse(5);
    expect(ws.readyState).toBe(0);
    h.opened(vid, "L2");
    await until(() => ws.readyState === 1);
    h.closed(vid, "L1");
    await elapse(5);
    expect(ws.readyState).toBe(1);
    h.closed(vid, "L2");
    await until(() => ws.readyState === 3);
    h.hub.close();
  });

  it("a tab whose own token expired gets nothing more from the shared socket and runs nothing through it, until it renews", async () => {
    const realNow = Date.now.bind(Date);
    let shiftMs = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shiftMs);
    try {
      const browser = new FakeBrowser();
      const server = messagesServer({ verify: verifyJwt });
      const now = Math.floor(realNow() / 1000);
      const a = tabClient(browser, server, { auth: () => jwt({ sub: "alice", exp: now + 100_000 }), refreshAuthBeforeExpiryMs: false });
      await until(() => a.client.tabRole === "leader");
      let bToken = jwt({ sub: "alice", exp: now + 60 });
      const b = tabClient(browser, server, { auth: () => bToken, refreshAuthBeforeExpiryMs: false });
      const wa = watch(a.client, list, { channel: "g" });
      const wb = watch(b.client, list, { channel: "g" });
      await until(() => wa.ok() && wb.ok());
      expect(shardSockets(server)).toHaveLength(1);

      shiftMs = 120_000; // b's own token has expired; the shared socket's (a's) has not
      server.mutateDirect(SHARD, "messages:send", { channel: "g", body: "after b expired" }, { subject: "alice" });
      await until(() => (wa.value() as string[]).includes("after b expired"));
      await elapse(20);
      expect(wb.seen.some((x) => ((x.value as string[] | undefined) ?? []).includes("after b expired"))).toBe(false);
      // Its subscription left the shared socket; its mutation never reaches the shard.
      expect(server.subscriptionCount(SHARD)).toBe(1);
      const ran = server.executions;
      await expect(settled(b.client.mutation(send, { channel: "g", body: "from an expired tab" }))).rejects.toMatchObject({ code: "auth_expired" });
      expect(server.executions).toBe(ran);

      // Its own renewal brings it back.
      bToken = jwt({ sub: "alice", exp: now + 200_000 });
      b.client.setAuth(() => bToken);
      await until(() => ((wb.value() as string[] | undefined) ?? []).includes("after b expired"));
      await expect(settled(b.client.mutation(send, { channel: "g", body: "renewed" }))).resolves.toBeTypeOf("string");
      await until(() => (wa.value() as string[]).includes("renewed"));
      expect(shardSockets(server)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("a hello the shard refused: a later sign-in of the same identity moves that tab off, the other tab never sees its values", async () => {
    const browser = new FakeBrowser();
    const now = Math.floor(Date.now() / 1000);
    // `jti: "bad"` is refused by the shard; the identity key leaves `jti` out, so both tokens have the same key.
    const server = messagesServer({ verify: (t) => (payloadOf(t) as { jti?: string }).jti === "bad" ? null : verifyJwt(t) });
    const bad = jwt({ sub: "alice", jti: "bad", exp: now + 1000 });
    const tabs = { name: "refused-hello" };
    const a = tabClient(browser, server, { auth: () => bad, refreshAuthBeforeExpiryMs: false, holdNew: true, tabs });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { auth: () => bad, refreshAuthBeforeExpiryMs: false, tabs });
    const sent = toLeader(browser, tabs.name);
    const wa = watch(a.client, me);
    const wb = watch(b.client, me);
    // Both said hello on the shared socket before the shard's answer (the refusal, then ready) came.
    await until(() => a.sockets.length === 1 && sentOf(a.sockets[0]!, "hello").length === 1 && sent("hello") === 1);
    a.sockets[0]!.release();
    await until(() => wa.ok() && wb.ok());
    expect([wa.value(), wb.value()]).toEqual([null, null]);
    const refused = shardSockets(server);
    expect(refused).toHaveLength(1);
    b.client.setAuth(() => jwt({ sub: "alice", jti: "good", exp: now + 2000 }));
    await until(() => wb.value() === "alice");
    await elapse(20);
    expect(wa.seen.every((x) => x.value === undefined || x.value === null)).toBe(true);
    expect(sentOf(refused[0]!, "auth")).toHaveLength(0);
  });

  it("a hello the shard refused is said to the tabs that have its token: another tab of the same user goes on with its own", async () => {
    const browser = new FakeBrowser();
    const exp = Math.floor(Date.now() / 1000) + 1000;
    const server = messagesServer({ verify: (t) => (payloadOf(t) as { jti?: string }).jti === "bad" ? null : verifyJwt(t) });
    const bad = jwt({ sub: "alice", jti: "bad", exp });
    const tabs = { name: "refused-other" };
    const o = { refreshAuthBeforeExpiryMs: false as const, tabs };
    const a = tabClient(browser, server, { ...o, auth: () => bad, holdNew: true });
    await until(() => a.client.tabRole === "leader");
    const same = tabClient(browser, server, { ...o, auth: () => bad });
    const good = tabClient(browser, server, { ...o, auth: () => jwt({ sub: "alice", jti: "good", exp }) });
    const auth = watchAuth(good.client);
    const states: string[] = [];
    auth.subscribe(() => void states.push(auth.getSnapshot().status));
    const sent = toLeader(browser, tabs.name);
    const [wa, ws, wg] = [a, same, good].map((t) => watch(t.client, me)) as [ReturnType<typeof watch>, ReturnType<typeof watch>, ReturnType<typeof watch>];
    await until(() => a.sockets.length === 1 && sentOf(a.sockets[0]!, "hello").length === 1 && sent("hello") === 2);
    a.sockets[0]!.release();
    await until(() => wa.ok() && ws.ok() && wg.value() === "alice");
    expect([wa.value(), ws.value(), states.includes("refused")]).toEqual([null, null, false]);
    expect(wg.seen.every((x) => x.value === undefined || x.value === "alice")).toBe(true);
    // The two whose token it was stay together: one socket for them, one for the other.
    expect(shardSockets(server)).toHaveLength(2);
  });

  it("an observer that closes the client when it becomes leader frees the lock: the next tab leads", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const holder: { client?: Tab["client"] } = {};
    const a = tabClient(browser, server, { tabs: { onRoleChange: (r) => r === "leader" && holder.client?.close() } });
    holder.client = a.client;
    await until(() => a.client.tabRole === "closed");
    const b = tabClient(browser, server);
    await until(() => b.client.tabRole === "leader");
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wb.ok());
  });

  it("a hub closed in the task that built it does not hold its tab lock once granted", async () => {
    const browser = new FakeBrowser();
    const tab = browser.tab();
    const NoWS = class {} as unknown as WebSocketConstructor;
    const hub = createMultiTab({ name: "closed-early", locks: tab.locks, BroadcastChannel: tab.BroadcastChannel, lifecycle: false, WebSocket: NoWS, heartbeat: false })!;
    hub.close(); // before the lock's grant callback ran
    await elapse(5);
    expect(browser.locks.holder(`ember-ws:closed-early:tab:${hub.id}`)).toBeUndefined();
    expect(browser.locks.holder("ember-ws:closed-early")).toBeUndefined();
  });

  it("a tab that adopted the leader's clientId stores it (its queue keeps the dedup key after a reload)", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer();
    const a = tabClient(browser, server, { clientId: "explicit-leader-id" });
    await until(() => a.client.tabRole === "leader");
    await settled(a.client.ready());
    const storage = new MemoryPendingStorage();
    const b = tabClient(browser, server, { storage });
    await settled(b.client.ready());
    expect(b.client.clientId).toBe("explicit-leader-id");
    expect(await storage.getClientId()).toBe("explicit-leader-id");
  });

  it("a mutation whose first socket left: its resend waits for that attempt's answer, a success settles it without going out again", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ack: true });
    const tabs = { name: "resend-ok" };
    const a = tabClient(browser, server, { auth: () => "user:alice", tabs });
    await until(() => a.client.tabRole === "leader");
    let emit: (e: "online" | "offline") => void = () => {};
    const b = tabClient(browser, server, { auth: () => "user:alice", tabs, connectivity: { subscribe: (e) => ((emit = e as typeof emit), () => {}) } });
    const sent = toLeader(browser, tabs.name);
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    const shared = shardSockets(server)[0]!;
    shared.hold();
    const p = b.client.mutation(send, { channel: "g", body: "once" });
    await until(() => server.executions === 1);
    expect(sent("mut")).toBe(1);
    // b's virtual socket goes and comes back (offline, online): same group, and its client resends the mutation there.
    emit("offline");
    await until(() => b.client.connectionState().shards[SHARD] === "offline");
    emit("online");
    await until(() => b.client.connectionState().shards[SHARD] === "open");
    // The resent `mut` has reached the leader (before `shared.release()`).
    await until(() => sent("mut") === 2);
    // One attempt of a mid out at a time: the resend waits for the answer to the first one.
    expect(sentOf(shared, "mut")).toHaveLength(1);
    shared.release();
    await expect(settled(p)).resolves.toBeTypeOf("string");
    expect(sentOf(shared, "mut")).toHaveLength(1);
    expect(server.executions).toBe(1);
    expect(shardSockets(server)).toEqual([shared]);
  });

  it("the answer to the attempt of a socket that left never settles the resent mutation: after a refusal, the resend goes out", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ack: true });
    const tabs = { name: "resend-refused" };
    const a = tabClient(browser, server, { auth: () => "user:alice", tabs });
    await until(() => a.client.tabRole === "leader");
    let emit: (e: "online" | "offline") => void = () => {};
    const b = tabClient(browser, server, { auth: () => "user:alice", tabs, connectivity: { subscribe: (e) => ((emit = e as typeof emit), () => {}) } });
    const sent = toLeader(browser, tabs.name);
    const wa = watch(a.client, list, { channel: "g" }); // keeps the shared socket while b's virtual socket is away
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    const shared = shardSockets(server)[0]!;
    shared.hold();
    const p = b.client.mutation(send, { channel: "g", body: "once" });
    await until(() => shared.held!.some((f) => f.includes('"t":"mres"')));
    emit("offline"); // its first virtual socket leaves with that attempt unanswered
    await until(() => b.client.connectionState().shards[SHARD] === "offline");
    emit("online");
    await until(() => b.client.connectionState().shards[SHARD] === "open");
    // The resent `mut` has reached the leader, which keeps it while the first attempt is unanswered.
    await until(() => sent("mut") === 2);
    expect(sentOf(shared, "mut")).toHaveLength(1);
    // The shard refused the first attempt (expired before it ran): that refusal is no answer to the resend.
    const at = shared.held!.findIndex((f) => f.includes('"t":"mres"'));
    const refuse = (x: unknown) => {
      const r = x as { t: string; mid: string };
      return r.t === "mres" ? { t: "mres", mid: r.mid, ok: false, error: { code: "auth_expired", message: "the token expired" } } : x;
    };
    const frame = JSON.parse(shared.held![at]!) as unknown;
    shared.held![at] = JSON.stringify(Array.isArray(frame) ? frame.map(refuse) : refuse(frame));
    shared.release();
    await expect(settled(p)).resolves.toBeTypeOf("string");
    // The resend went out after the refusal, and the shard answered it (from its dedup: one execution).
    expect(sentOf(shared, "mut")).toHaveLength(2);
    expect(server.executions).toBe(1);
  });

  it("a sensitive attempt still awaiting its session check when its socket left: a later attempt's success is not lost to it, nor its refusal handed over", async () => {
    // The shard does not answer the attempts of one mid in order: a `sensitive` one awaits `checkSensitive`, while a
    // later one may run and commit first. Here the oldest attempt is refused last, after the later one succeeded.
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true, ack: true });
    const tabs = { name: "resend-sensitive" };
    const a = tabClient(browser, server, { auth: () => "user:alice", tabs });
    await until(() => a.client.tabRole === "leader");
    let emit: (e: "online" | "offline") => void = () => {};
    const b = tabClient(browser, server, { auth: () => "user:alice", tabs, connectivity: { subscribe: (e) => ((emit = e as typeof emit), () => {}) } });
    const sent = toLeader(browser, tabs.name);
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    const shared = shardSockets(server)[0]!;
    shared.holdIncoming();
    const p = b.client.mutation(send, { channel: "g", body: "sensitive" });
    const isMut = (x: unknown) => (x as { t?: unknown } | null)?.t === "mut";
    const hasMut = (f: string) => f !== "ping" && [JSON.parse(f) as unknown].flat().some(isMut);
    await until(() => shared.heldIncoming!.some(hasMut));
    emit("offline");
    await until(() => b.client.connectionState().shards[SHARD] === "offline");
    emit("online");
    await until(() => b.client.connectionState().shards[SHARD] === "open");
    // Its resend has reached the leader (it waits there for the oldest attempt's answer).
    await until(() => sent("mut") === 2);
    // The oldest attempt waits on its session check (taken out); anything sent after it reaches the shard and runs.
    const at = shared.heldIncoming!.findIndex(hasMut);
    const oldest = [JSON.parse(shared.heldIncoming![at]!) as unknown].flat();
    const mid = (oldest.find(isMut) as { mid: unknown }).mid;
    const rest = oldest.filter((x) => !isMut(x));
    if (rest.length) shared.heldIncoming![at] = JSON.stringify(rest);
    else shared.heldIncoming!.splice(at, 1);
    shared.releaseIncoming();
    await elapse(20);
    // Then its check fails (the session was signed out meanwhile, say): its refusal comes last.
    shared.deliver(JSON.stringify({ t: "mres", mid, ok: false, error: { code: "unauthenticated", message: "the session is no longer valid" } }));
    await expect(settled(p)).resolves.toBeTypeOf("string");
    expect(server.executions).toBe(1);
  });

  it("waiting members are greeted when the shard refuses the hello token (unauthenticated, then ready, one frame)", async () => {
    const browser = new FakeBrowser();
    const server = messagesServer({ batch: true });
    const tabs = { name: "greeted" };
    const a = tabClient(browser, server, { auth: () => "nope", holdNew: true, tabs });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { auth: () => "nope", tabs });
    const sent = toLeader(browser, tabs.name);
    const w = [a, b].map((t) => watch(t.client, me));
    // Both members said hello (b's waits at the leader) before the shard's answer comes.
    await until(() => a.sockets.length === 1 && sentOf(a.sockets[0]!, "hello").length === 1 && sent("hello") === 1);
    a.sockets[0]!.release();
    await until(() => w.every((x) => x.ok()));
    expect(w.map((x) => x.value())).toEqual([null, null]);
    expect(shardSockets(server)).toHaveLength(1);
  });

  it("a page back from freeze asks the leader again for a socket opened while it was away", async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const doc = new EventTarget();
    const win = new EventTarget();
    const saved = { document: g.document, add: g.addEventListener, remove: g.removeEventListener };
    g.document = doc;
    g.addEventListener = win.addEventListener.bind(win);
    g.removeEventListener = win.removeEventListener.bind(win);
    try {
      const browser = new FakeBrowser();
      const server = messagesServer();
      const a = tabClient(browser, server);
      await until(() => a.client.tabRole === "leader");
      const b = tabClient(browser, server, { openTimeoutMs: 60_000, tabs: { lifecycle: true } });
      await until(() => b.client.tabRole === "follower");
      doc.dispatchEvent(new Event("freeze"));
      b.tab.freeze();
      const wb = watch(b.client, list, { channel: "g" });
      await elapse(30); // its `open` went out; the leader's `opened` did not reach the frozen page
      b.tab.thaw();
      doc.dispatchEvent(new Event("resume"));
      await until(() => wb.ok(), 1000);
      expect(b.sockets).toHaveLength(0);
    } finally {
      for (const t of open.splice(0)) t.client.close();
      g.document = saved.document;
      g.addEventListener = saved.add;
      g.removeEventListener = saved.remove;
    }
  });
});

describe("FakeBrowser (testing helper)", () => {
  it("a dead tab's lock request settles (rejected); a tab that crashes before its grant runs none of its code", async () => {
    const browser = new FakeBrowser();
    const dead = browser.tab();
    dead.crash();
    await expect(dead.locks.request("x", () => 1)).rejects.toThrow(/gone/);
    const a = browser.tab();
    const b = browser.tab();
    const ran: string[] = [];
    const pa = a.locks.request("y", () => void ran.push("a"));
    const pb = b.locks.request("y", () => void ran.push("b"));
    a.crash(); // before the grant's callback ran
    await expect(pa).rejects.toThrow(/gone/);
    await pb;
    expect(ran).toEqual(["b"]);
    const c = browser.tab();
    c.crash();
    const d = browser.tab();
    let releaseZ!: () => void;
    const held = d.locks.request("z", () => new Promise<void>((r) => (releaseZ = r)));
    const e = browser.tab();
    const pe = e.locks.request("z", { ifAvailable: true }, () => void ran.push("e"));
    e.crash();
    await expect(pe).rejects.toThrow(/gone/);
    releaseZ();
    await held;
    expect(ran).toEqual(["b"]);
  });

  it("a request queued behind another tab's lock rejects when its tab crashes (and is never granted)", async () => {
    const browser = new FakeBrowser();
    const a = browser.tab();
    const b = browser.tab();
    let release!: () => void;
    const held = a.locks.request("q", () => new Promise<void>((r) => (release = r)));
    await elapse(1);
    const ran: string[] = [];
    const pb = b.locks.request("q", () => void ran.push("b"));
    b.crash(); // queued behind a
    await expect(pb).rejects.toThrow(/gone/);
    release();
    await held;
    await elapse(1);
    expect(ran).toEqual([]);
    expect(browser.locks.holder("q")).toBeUndefined();
  });

  it("every destination gets its own copy of a message", async () => {
    const browser = new FakeBrowser();
    const [t1, t2, t3] = [browser.tab(), browser.tab(), browser.tab()];
    const from = new t1.BroadcastChannel("c");
    const seen: unknown[] = [];
    for (const t of [t2, t3]) {
      new t.BroadcastChannel("c").addEventListener("message", (ev) => {
        seen.push(structuredClone(ev.data));
        (ev.data as { n: number }).n = 99;
      });
    }
    from.postMessage({ n: 1 });
    await elapse(5);
    expect(seen).toEqual([{ n: 1 }, { n: 1 }]);
  });
});

/** A leader hub of its own and raw virtual sockets on it (frames written by the test, as a client would). */
function rawLeader(server: FakeEmberServer) {
  const browser = new FakeBrowser();
  const tab = browser.tab();
  const hub = createMultiTab({ name: `raw${Math.random()}`, locks: tab.locks, BroadcastChannel: tab.BroadcastChannel, lifecycle: false, openTimeoutMs: 2_000, WebSocket: server.WebSocket, heartbeat: false })!;
  const WS = hub.socketConstructor();
  const member = async (hello: Record<string, unknown>) => {
    const ws = new WS(`wss://ember.test/ws?shard=${encodeURIComponent(SHARD)}`);
    const got: Array<Record<string, unknown>> = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as unknown;
      for (const x of Array.isArray(m) ? m : [m]) got.push(x as Record<string, unknown>);
    };
    await until(() => ws.readyState === 1);
    ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, clientId: "raw-client", features: ["batch", "ident"], ...hello }));
    await until(() => got.some((m) => m.t === "ready"));
    const snaps = (qid: string) => got.filter((m) => (m.t === "snap" || m.t === "err") && m.qid === qid);
    return { ws, got, snaps, send: (msgs: unknown[]) => ws.send(JSON.stringify(msgs)) };
  };
  return { hub, member, close: () => hub.close() };
}

describe("multiTab: the leader's frames to the shard", () => {
  it("many fallback subs out of one shard frame go in batches within the shard's limit (MAX_BATCH_MESSAGES)", async () => {
    const server = messagesServer({ batch: true, ident: true });
    const raw = rawLeader(server);
    try {
      await until(() => raw.hub.role === "leader");
      const a = await raw.member({});
      const b = await raw.member({});
      const ready = a.got.find((m) => m.t === "ready")!;
      const args = { channel: "g" };
      // The value once, to resume from it; then nobody holds it.
      a.send([{ t: "sub", qid: "first", fn: "messages:list", args }]);
      await until(() => a.snaps("first").length === 1);
      const snap = a.snaps("first")[0]!;
      a.send([{ t: "unsub", qid: "first" }]);
      await until(() => server.subscriptionCount(SHARD) === 0);
      // One `sub` with a resume the shard answers `unchanged` (the leader then holds no value), 600 waiting on it
      // without one: each goes to the shard on its own, out of that one answer.
      const plain = (tag: string, n: number) => Array.from({ length: n }, (_, i) => ({ t: "sub", qid: `${tag}${i}`, fn: "messages:list", args }));
      a.send([{ t: "sub", qid: "r", fn: "messages:list", args, resume: { version: snap.version, epoch: ready.epoch, ik: snap.ik } }, ...plain("a", 300)]);
      b.send(plain("b", 300));
      await until(() => server.subscriptionCount(SHARD) === 601, 3000);
      const [ws] = shardSockets(server);
      expect(Math.max(...ws!.batchSizes)).toBeLessThanOrEqual(512);
      expect(ws!.received.filter((m) => m !== "pong" && m.t === "err")).toEqual([]);
      expect(a.snaps("r")[0]).toMatchObject({ t: "snap", unchanged: true });
      for (let i = 0; i < 300; i++) {
        expect(a.snaps(`a${i}`)[0]).toMatchObject({ t: "snap", value: [] });
        expect(b.snaps(`b${i}`)[0]).toMatchObject({ t: "snap", value: [] });
      }
    } finally {
      raw.close();
    }
  });

  it("a refusal of the token in the upgrade is said to the tabs that offered it, whatever token their `hello` had", async () => {
    const tab = new FakeBrowser().tab();
    const shared: FakeShared[] = [];
    class FakeShared {
      readyState = 0;
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      constructor(readonly url: string, readonly protocols: string[]) {
        shared.push(this);
      }
      send(): void {}
      close(): void {}
    }
    const hub = createMultiTab({ name: "offered", locks: tab.locks, BroadcastChannel: tab.BroadcastChannel, lifecycle: false, openTimeoutMs: 60_000, WebSocket: FakeShared as unknown as WebSocketConstructor, heartbeat: false })!;
    try {
      await until(() => hub.role === "leader");
      const WS = hub.socketConstructor();
      const token = (jti: string) => jwt({ sub: "alice", jti, exp: 9e9 });
      const member = async (offers: string, says: string) => {
        const ws = new WS("wss://x/ws", ["ember", offers]);
        const got: unknown[] = [];
        ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
        ws.onclose = (e) => void got.push((e as { code: number }).code);
        await until(() => ws.readyState === 1);
        ws.send(JSON.stringify({ t: "hello", clientId: "c", token: says }));
        return got;
      };
      // The first one's token was renewed while its socket was on its way; the second offered the new one from the start.
      const [first, second] = [await member(token("old"), token("new")), await member(token("new"), token("new"))];
      expect(shared.map((x) => x.protocols)).toEqual([["ember", token("old")]]);
      const refusal = { t: "err", code: "unauthenticated", message: "no longer good", offered: true };
      shared[0]!.onmessage!({ data: JSON.stringify(refusal) });
      await until(() => first.length > 0 && second.length > 0);
      expect([first, second]).toEqual([[refusal], [4101]]);
      // The refused offer comes again first: the other tab does not join it.
      await member(token("old"), token("new"));
      await member(token("new"), token("new"));
      expect(shared.slice(1).map((x) => x.protocols[1])).toEqual([token("old"), token("new")]);
    } finally {
      hub.close();
    }
  });

  it("a member that fell back to its own sub and subscribes again to the shared query (a resume that fits) ends its own", async () => {
    const server = messagesServer({ batch: true, ident: true });
    const raw = rawLeader(server);
    try {
      await until(() => raw.hub.role === "leader");
      const a = await raw.member({});
      const b = await raw.member({});
      const ready = a.got.find((m) => m.t === "ready")!;
      const args = { channel: "g" };
      a.send([{ t: "sub", qid: "first", fn: "messages:list", args }]);
      await until(() => a.snaps("first").length === 1);
      const snap = a.snaps("first")[0]!;
      a.send([{ t: "unsub", qid: "first" }]);
      await until(() => server.subscriptionCount(SHARD) === 0);
      const resume = { version: snap.version, epoch: ready.epoch, ik: snap.ik };
      // Shared, answered `unchanged`: the leader holds no value, so b's plain sub goes to the shard on its own.
      a.send([{ t: "sub", qid: "r", fn: "messages:list", args, resume }]);
      await until(() => a.snaps("r").length === 1);
      b.send([{ t: "sub", qid: "w", fn: "messages:list", args }]);
      await until(() => b.snaps("w").length === 1);
      expect(server.subscriptionCount(SHARD)).toBe(2);
      // Again on "w", now with a resume the leader can answer: it joins the shared query, and its own one ends.
      b.send([{ t: "sub", qid: "w", fn: "messages:list", args, resume }]);
      await until(() => b.snaps("w").length === 2);
      expect(b.snaps("w")[1]).toMatchObject({ t: "snap", unchanged: true });
      await until(() => server.subscriptionCount(SHARD) === 1);
      // And its unsub leaves nothing of it on the shard; a still holds the shared one.
      b.send([{ t: "unsub", qid: "w" }]);
      await elapse(20);
      expect(server.subscriptionCount(SHARD)).toBe(1);
    } finally {
      raw.close();
    }
  });

  it("after the shared socket's authExpired, a new sub is not answered from the leader's copy: it goes to the shard", async () => {
    let skew = 0;
    const server = messagesServer({ batch: true, ident: true, verify: verifyJwt, now: () => Date.now() + skew });
    const raw = rawLeader(server);
    try {
      await until(() => raw.hub.role === "leader");
      // Unexpired here; the shard's clock is ahead (or the token is cut short there): it expires it first.
      const token = jwt({ sub: "ana", exp: Math.floor(Date.now() / 1000) + 60 });
      const a = await raw.member({ token });
      a.send([{ t: "sub", qid: "q1", fn: "messages:list", args: { channel: "g" } }]);
      await until(() => a.snaps("q1").length === 1);
      expect(a.snaps("q1")[0]).toMatchObject({ t: "snap", value: [] });
      skew = 120_000;
      a.send([{ t: "sub", qid: "q2", fn: "messages:list", args: { channel: "h" } }]);
      await until(() => a.got.some((m) => m.t === "authExpired"));
      // Another tab of the same identity (same token: no renewal) subscribes to the query the leader holds.
      const b = await raw.member({ token });
      await until(() => b.got.some((m) => m.t === "authExpired"));
      b.send([{ t: "sub", qid: "q1", fn: "messages:list", args: { channel: "g" } }]);
      await until(() => b.snaps("q1").length === 1);
      expect(b.snaps("q1")[0]).toMatchObject({ t: "err", code: "auth_expired" });
      expect(b.got.filter((m) => m.t === "snap")).toEqual([]);
    } finally {
      raw.close();
    }
  });
});

describe("multiTab: channels (feature ephemeral)", () => {
  const F = { features: ["batch", "ident", "ephemeral"] };
  const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
  const pubsOut = (server: FakeEmberServer) => shardSockets(server).flatMap((ws) => ws.sent.filter((m) => m !== "ping" && m.t === "pub"));
  const refused = { payload: (d: unknown) => (isObj(d) && d.bad ? "invalid_payload" : undefined), state: (s: unknown) => (isObj(s) && s.bad ? "invalid_state" : undefined) };

  it("a pub reaches the other tabs only once the shard took it; a tab not in the channel cannot publish through the shared member", async () => {
    const server = messagesServer({ batch: true, ident: true, ephemeral: refused });
    const raw = rawLeader(server);
    try {
      await until(() => raw.hub.role === "leader");
      const a = await raw.member(F);
      const b = await raw.member(F);
      const other = await raw.member({ ...F, token: "user:bia" });
      a.send([{ t: "join", ch: "r" }]);
      other.send([{ t: "join", ch: "r" }]);
      await until(() => a.got.some((m) => m.t === "joined") && other.got.some((m) => m.t === "joined"));
      // `b` never joined: refused by the leader, as the shard would; nothing goes out under the shared member.
      b.send([{ t: "pub", ch: "r", data: { n: 0 } }]);
      await until(() => b.got.some((m) => m.t === "err" && m.code === "not_joined"));
      expect(pubsOut(server)).toEqual([]);
      b.send([{ t: "join", ch: "r" }]);
      await until(() => b.got.some((m) => m.t === "joined"));
      // A payload the shard refuses: no tab gets it, only the sender hears the refusal.
      a.send([{ t: "pub", ch: "r", data: { bad: true } }]);
      await until(() => a.got.some((m) => m.t === "err" && m.code === "invalid_payload"));
      a.send([{ t: "pub", ch: "r", data: { n: 1 } }]);
      await until(() => b.got.some((m) => m.t === "msg") && other.got.some((m) => m.t === "msg"));
      expect(b.got.filter((m) => m.t === "msg").map((m) => m.data)).toEqual([{ n: 1 }]);
      expect(other.got.filter((m) => m.t === "msg").map((m) => m.data)).toEqual([{ n: 1 }]);
      expect(b.got.filter((m) => m.t === "err" && m.code === "invalid_payload")).toEqual([]);
      // The leader's refs stay between it and the shard.
      expect([...a.got, ...b.got].some((m) => "ref" in m)).toBe(false);
    } finally {
      raw.close();
    }
  });

  it("a refused state update keeps the tab in; the leader caches only the state the shard accepted", async () => {
    const server = messagesServer({ batch: true, ident: true, ephemeral: refused });
    const raw = rawLeader(server);
    try {
      await until(() => raw.hub.role === "leader");
      const a = await raw.member(F);
      const b = await raw.member(F);
      a.send([{ t: "join", ch: "r", state: { name: "A" } }]);
      await until(() => a.got.some((m) => m.t === "joined"));
      b.send([{ t: "join", ch: "r" }]);
      await until(() => b.got.some((m) => m.t === "joined"));
      const joinsOut = () => shardSockets(server).flatMap((ws) => ws.sent.filter((m) => m !== "ping" && m.t === "join")).length;
      expect(joinsOut()).toBe(1);
      a.send([{ t: "join", ch: "r", state: { bad: true } }]);
      await until(() => a.got.some((m) => m.t === "err" && m.code === "invalid_state"));
      expect(b.got.some((m) => m.t === "err")).toBe(false);
      // Still in: what the other tab publishes reaches it.
      b.send([{ t: "pub", ch: "r", data: "to a" }]);
      await until(() => a.got.some((m) => m.t === "msg"));
      // The same refused state again goes to the shard (it was never the member's): refused again.
      a.send([{ t: "join", ch: "r", state: { bad: true } }]);
      await until(() => a.got.filter((m) => m.t === "err" && m.code === "invalid_state").length === 2);
      expect(joinsOut()).toBe(3);
      // The accepted one: a tab joining with it is answered by the leader.
      const c = await raw.member(F);
      c.send([{ t: "join", ch: "r", state: { name: "A" } }]);
      await until(() => c.got.some((m) => m.t === "joined"));
      expect(joinsOut()).toBe(3);
    } finally {
      raw.close();
    }
  });

  it("a tab whose token expired is told; its renewal brings the member list it missed", async () => {
    const realNow = Date.now.bind(Date);
    let shiftMs = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shiftMs);
    const server = messagesServer({ batch: true, ident: true, verify: verifyJwt, ephemeral: true });
    const raw = rawLeader(server);
    try {
      await until(() => raw.hub.role === "leader");
      const now = Math.floor(realNow() / 1000);
      const a = await raw.member({ ...F, token: jwt({ sub: "ana", exp: now + 100_000 }) });
      const b = await raw.member({ ...F, token: jwt({ sub: "ana", exp: now + 60 }) });
      const other = await raw.member({ ...F, token: jwt({ sub: "bia", exp: now + 100_000 }) });
      a.send([{ t: "join", ch: "r" }]);
      await until(() => a.got.some((m) => m.t === "joined"));
      b.send([{ t: "join", ch: "r" }]);
      other.send([{ t: "join", ch: "r" }]);
      await until(() => b.got.some((m) => m.t === "joined") && a.got.some((m) => m.t === "members"));
      await until(() => b.got.some((m) => m.t === "members"));
      shiftMs = 120_000; // b's own token has expired; the shared socket's (a's) has not
      other.send([{ t: "leave", ch: "r" }]);
      await until(() => a.got.filter((m) => m.t === "members").length === 2);
      await until(() => b.got.some((m) => m.t === "authExpired"));
      expect(b.got.filter((m) => m.t === "members")).toHaveLength(1);
      // A renewal that does not go to the shard (the shared socket's token is later): the leader sends the list.
      b.send([{ t: "auth", token: jwt({ sub: "ana", exp: now + 90_000 }) }]);
      await until(() => b.got.filter((m) => m.t === "joined").length === 2);
      const last = b.got.filter((m) => m.t === "joined").at(-1)!;
      expect((last.members as Array<{ user: string }>).map((m) => m.user)).toEqual(["ana"]);
    } finally {
      raw.close();
      clock.mockRestore();
    }
  });
});

// Slice 4c of the bucketed catalog (#218, catalog §5 "Clients (slice 4c)"): a shard that holds mutations until it
// registers closes the holding socket with 1013 at the end of a failed period. Through the hub that is the shared
// socket: the code reaches every tab, and no slot or queued attempt survives the close (`end`: members dropped, then
// `g.mids.clear()`), so each tab resends in its own queue order on its next socket (I14). No hub change: these pin it.
describe("multiTab: a 1013 close of the shared socket (catalog slice 4c)", () => {
  /** A messages server that records the order in which mutations run. */
  const orderedServer = () => {
    const order: string[] = [];
    const server = messagesServer({
      mutations: {
        "messages:send": (db, { channel, body }) => {
          order.push(body as string);
          return db.insert("messages", { channel, body });
        },
      },
    });
    return { server, order };
  };
  const backoff = { initialMs: 100, maxMs: 1_600 };
  /**
   * A seeded `random` in [0.9, 1): a reconnection delay is then 95 to 100 % of its cap, and mids (drawn from it) stay
   * distinct, as one that always answers 1 would not (every mid the same: one slot at the leader).
   */
  const nearOne = (seed: number) => () => 0.9 + ((seed = (seed * 48271) % 2147483647) / 2147483647) * 0.1;

  it("the code reaches every tab (both slow their reconnects); no attempt survives; each tab resends in its own order and every mutation runs once", async () => {
    const browser = new FakeBrowser();
    const { server, order } = orderedServer();
    const tabs = { name: "gate-1013" };
    const a = tabClient(browser, server, { tabs, backoff, random: nearOne(7) });
    await until(() => a.client.tabRole === "leader");
    const b = tabClient(browser, server, { tabs, backoff, random: nearOne(11) });
    const wa = watch(a.client, list, { channel: "g" });
    const wb = watch(b.client, list, { channel: "g" });
    await until(() => wa.ok() && wb.ok());
    server.holdMutations(SHARD);
    const ps = [a.client.mutation(send, { channel: "g", body: "a1" }), b.client.mutation(send, { channel: "g", body: "b1" }), a.client.mutation(send, { channel: "g", body: "a2" }), b.client.mutation(send, { channel: "g", body: "b2" })];
    let settledCount = 0;
    for (const p of ps) void p.finally(() => settledCount++);
    await until(() => server.heldMutations(SHARD) === 4);
    // Two failed periods in a row: each tab reconnects after its own backoff, kept across `ready` after a 1013 (100, then
    // 200 ms caps); without the code reaching the tabs both would come back within 100 ms each time.
    const back: number[] = [];
    for (let i = 0; i < 2; i++) {
      const at = Date.now();
      expect(server.closeHolding(SHARD)).toBe(1);
      await until(() => server.heldMutations(SHARD) === 4, 10_000);
      back.push(Date.now() - at);
    }
    expect(back[0]).toBeGreaterThanOrEqual(95);
    expect(back[0]).toBeLessThan(190);
    expect(back[1]).toBeGreaterThanOrEqual(190);
    expect(shardSockets(server)).toHaveLength(1);
    expect(settledCount).toBe(0);
    server.releaseMutations(SHARD);
    await settled(Promise.all(ps));
    expect(settledCount).toBe(4);
    expect(order.filter((x) => x.startsWith("a"))).toEqual(["a1", "a2"]);
    expect(order.filter((x) => x.startsWith("b"))).toEqual(["b1", "b2"]);
    expect(server.executions).toBe(4);
  });

  it("a reloaded tab whose earlier attempts are out on the shared socket: its resends wait in the slots, the 1013 close clears them, and it resends in queue order (I14)", async () => {
    const browser = new FakeBrowser();
    const { server, order } = orderedServer();
    const tabs = { name: "gate-reload" };
    const a = tabClient(browser, server, { tabs });
    await until(() => a.client.tabRole === "leader");
    await settled(a.client.ready());
    const storage = new MemoryPendingStorage();
    const b = tabClient(browser, server, { tabs, storage });
    await settled(b.client.ready());
    server.holdMutations(SHARD);
    void b.client.mutation(send, { channel: "g", body: "m1" }).catch(() => {});
    void b.client.mutation(send, { channel: "g", body: "m2" }).catch(() => {});
    await until(() => server.heldMutations(SHARD) === 2);
    // The reload: the left member's attempts stay out on the shared socket; the new tab loads the same queue.
    b.crash();
    const b2 = tabClient(browser, server, { tabs, storage });
    const wb = watch(b2.client, list, { channel: "g" });
    await until(() => wb.ok() && b2.client.connectionState().pendingMutations === 2);
    // Its resends are queued at the leader behind the attempts out (one attempt of a mid out at a time).
    await elapse(50);
    expect(server.heldMutations(SHARD)).toBe(2);
    expect(sentOf(shardSockets(server)[0]!, "mut")).toHaveLength(2);
    // The period fails: the shared socket closes with 1013, the slots and their queues go with it, and the tab resends
    // m1 then m2 on its next socket.
    expect(server.closeHolding(SHARD)).toBe(1);
    await until(() => server.heldMutations(SHARD) === 2, 10_000);
    const fresh = shardSockets(server)[0]!;
    expect(sentOf(fresh, "mut").map((m) => (m as unknown as { args: { body: string } }).args.body)).toEqual(["m1", "m2"]);
    server.releaseMutations(SHARD);
    await until(() => b2.client.connectionState().pendingMutations === 0, 10_000);
    expect(order).toEqual(["m1", "m2"]);
    expect(server.executions).toBe(2);
  });
});
