// Encrypted presence (PR 8, `@freecorps/ember-presence/e2ee`): `Presence` on `encryptedChannels` over the client's fake
// server, whose `payload` / `state` checks are the shard's (`encryptedChannel`): the shard relays only ciphertext, the
// members with the room key see names, typing and cursors, a member without it sees nothing (and cannot inject).
import { EmberClient } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { checkChannelValue, defineApp } from "@freecorps/ember-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Presence } from "../src/index.ts";
import { encryptedChannel, encryptedChannels } from "../src/e2ee.ts";

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const x of open.splice(0)) x.close();
});
const until = (cond: () => unknown, timeout = 2000) => vi.waitFor(() => { if (!cond()) throw new Error("condition not met"); }, { timeout, interval: 2 });

const def = defineApp({ channels: { "room:*": encryptedChannel({ authorize: () => true }) } }).channels["room:*"]!;
const roomKey = new Uint8Array(32).fill(7);
const otherKey = new Uint8Array(32).fill(9);

function setup() {
  const server = new FakeEmberServer({ ephemeral: { payload: (d) => (checkChannelValue(def, "payload", d) ? "bad_payload" : undefined), state: (s) => (checkChannelValue(def, "state", s) ? "bad_state" : undefined) } });
  const presence = (user: string, key: Uint8Array, state?: { name: string }) => {
    const c = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "room:1", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${user}` });
    open.push(c);
    const p = new Presence<{ name: string }>(encryptedChannels(c, { user, key: (_room, epoch) => (epoch === undefined || epoch === 3 ? { epoch: 3, key } : null) }), "room:1", state ? { state } : {});
    open.push(p);
    return p;
  };
  const wire = () => JSON.stringify(server.history.flatMap((ws) => ws.sent));
  return { presence, wire };
}

describe("encrypted presence", () => {
  it("names, typing and cursors go encrypted; members with the key see them, the shard sees only { c }", async () => {
    const { presence, wire } = setup();
    const a = presence("ana", roomKey, { name: "Ana Secreta" });
    const b = presence("bia", roomKey, { name: "Bia Secreta" });
    await until(() => a.members().filter((m) => m.state?.name).length === 2);
    expect(a.members().map((m) => m.state?.name).sort()).toEqual(["Ana Secreta", "Bia Secreta"]);
    b.setTyping(true);
    for (let i = 0; i <= 5; i++) b.moveCursor({ x: 100 + i, y: 7 });
    await until(() => a.typing().length === 1 && a.cursors()[0]?.at.x === 105);
    const sent = wire();
    expect(sent).not.toContain("Secreta");
    expect(sent).not.toContain('"x":105');
    expect(sent).toMatch(/"c":"3\.[A-Za-z0-9_-]+"/);
  });

  it("a member without the room key sees members but no state, no typing, no cursor", async () => {
    const { presence } = setup();
    const a = presence("ana", roomKey, { name: "Ana" });
    const eve = presence("eve", otherKey, { name: "Eve" });
    await until(() => eve.members().length === 2 && a.members().length === 2);
    a.setTyping(true);
    a.moveCursor({ x: 1, y: 1 });
    eve.moveCursor({ x: 9, y: 9 });
    await new Promise((r) => setTimeout(r, 100));
    expect(eve.members().every((m) => m.state === undefined || m.self)).toBe(true);
    expect(eve.typing()).toEqual([]);
    expect(eve.cursors()).toEqual([]);
    expect(a.cursors()).toEqual([]); // eve's cursor, sealed under another key, is dropped
    expect(a.members().find((m) => m.user === "eve")?.state).toBeUndefined();
  });

  it("the shard's validators take only ciphertext envelopes", () => {
    expect(checkChannelValue(def, "payload", { c: "3.abc" })).toBeNull();
    expect(checkChannelValue(def, "payload", { k: "cursor", key: "k", at: null })).not.toBeNull();
    expect(checkChannelValue(def, "state", { name: "Ana" })).not.toBeNull();
  });
});

// Security review of PR 8 (S3, S4, N4): a relay fully controlled by a malicious shard. The sender is bound into every
// ciphertext; only the current epoch (plus the previous one in a short grace) opens; the opened-state cache is pruned.
function relay() {
  let members: any[] = [];
  const subs = new Set<(m: any) => void>();
  const changes = new Set<() => void>();
  const sentState: any[] = [];
  const sentMsg: any[] = [];
  const src = {
    channel: (name: string) => ({
      name, shard: "s", status: () => "joined", error: () => null, self: () => null,
      members: () => members,
      publish: (d: any) => (sentMsg.push(d), true),
      setState: (s: any) => void sentState.push(s),
      subscribe: (l: any) => (subs.add(l), () => subs.delete(l)),
      onChange: (l: any) => (changes.add(l), () => changes.delete(l)),
      leave: () => {},
    }),
  } as any;
  return { src, sentState, sentMsg, setMembers: (m: any[]) => { members = m; for (const l of changes) l(); }, deliver: (m: any) => { for (const l of subs) l(m); } };
}
const k2 = new Uint8Array(32).fill(2);
const k3 = new Uint8Array(32).fill(3);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("encrypted presence against the shard", () => {
  it("a state ciphertext re-attributed to another user does not open (sender in the AAD)", async () => {
    const ring = (_r: string, e?: number) => (e === undefined || e === 3 ? { epoch: 3, key: k3 } : null);
    const ra = relay();
    encryptedChannels(ra.src, { user: "ana", key: ring }).channel("room:1", { state: { name: "Ana (admin)" } });
    await until(() => ra.sentState.length === 1);
    const anaCt = ra.sentState[0];
    const rv = relay();
    const dropped: string[] = [];
    const ch = encryptedChannels(rv.src, { user: "vic", key: ring, onDropped: (_r, k) => dropped.push(k) }).channel<unknown, { name: string }>("room:1");
    rv.setMembers([{ id: "m-bia", user: "bia", self: false, state: anaCt }]);
    await until(() => dropped.length === 1);
    expect(ch.members()[0]).toMatchObject({ user: "bia", state: undefined });
    // The same ciphertext under its real sender opens.
    rv.setMembers([{ id: "m-ana", user: "ana", self: false, state: anaCt }]);
    await until(() => ch.members()[0]?.state);
    expect(ch.members()[0]).toMatchObject({ user: "ana", state: { name: "Ana (admin)" } });
  });

  it("a message under an old epoch (a removed member's key) is dropped; a replay under another user too", async () => {
    const ring = (_r: string, e?: number) => (e === undefined || e === 3 ? { epoch: 3, key: k3 } : e === 2 ? { epoch: 2, key: k2 } : null);
    const old = relay();
    encryptedChannels(old.src, { user: "mallory", key: () => ({ epoch: 2, key: k2 }) }).channel("room:1").publish({ k: "cursor", at: { x: 1, y: 2 } });
    const cur = relay();
    encryptedChannels(cur.src, { user: "ana", key: ring }).channel("room:1").publish({ hi: 1 });
    await until(() => old.sentMsg.length === 1 && cur.sentMsg.length === 1);
    const rv = relay();
    const got: any[] = [];
    const dropped: string[] = [];
    encryptedChannels(rv.src, { user: "vic", key: ring, onDropped: (_r, k) => dropped.push(k) }).channel("room:1").subscribe((m) => got.push(m));
    rv.deliver({ data: old.sentMsg[0], from: "m-x", user: "mallory" });
    rv.deliver({ data: cur.sentMsg[0], from: "m-a", user: "ana" });
    rv.deliver({ data: cur.sentMsg[0], from: "m-b", user: "bia" });
    await until(() => got.length + dropped.length === 3);
    expect(got).toEqual([{ data: { hi: 1 }, from: "m-a", user: "ana" }]);
    expect(dropped).toEqual(["msg", "msg"]);
  });

  it("after a rotation the previous epoch opens only inside the grace window", async () => {
    let current = 2;
    const ring = (_r: string, e?: number) => ((e ?? current) === 3 && current >= 3 ? { epoch: 3, key: k3 } : (e ?? current) === 2 ? { epoch: 2, key: k2 } : null);
    const lagging = relay();
    const lag = encryptedChannels(lagging.src, { user: "bia", key: () => ({ epoch: 2, key: k2 }) }).channel("room:1");
    const rv = relay();
    const got: any[] = [];
    const ch = encryptedChannels(rv.src, { user: "vic", key: ring, epochGraceMs: 80 }).channel("room:1");
    ch.subscribe((m) => got.push(m.data));
    lag.publish({ n: 1 });
    await until(() => lagging.sentMsg.length === 1);
    rv.deliver({ data: lagging.sentMsg[0], from: "m", user: "bia" });
    await until(() => got.length === 1);
    current = 3; // the room rotates; bia has not caught up yet
    const now = relay();
    encryptedChannels(now.src, { user: "ana", key: ring }).channel("room:1").publish({ n: "new" });
    await until(() => now.sentMsg.length === 1);
    rv.deliver({ data: now.sentMsg[0], from: "m-a", user: "ana" });
    await until(() => got.length === 2);
    lag.publish({ n: 2 });
    await until(() => lagging.sentMsg.length === 2);
    rv.deliver({ data: lagging.sentMsg[1], from: "m", user: "bia" });
    await until(() => got.length === 3);
    await sleep(120);
    lag.publish({ n: 3 });
    await until(() => lagging.sentMsg.length === 3);
    rv.deliver({ data: lagging.sentMsg[2], from: "m", user: "bia" });
    await sleep(40);
    expect(got).toEqual([{ n: 1 }, { n: "new" }, { n: 2 }]);
  });

  it("members join without a state (optional), and opened states are pruned when their member goes", async () => {
    expect(checkChannelValue(def, "state", undefined)).toBeNull();
    const ra = relay();
    encryptedChannels(ra.src, { user: "ana", key: () => ({ epoch: 3, key: k3 }) }).channel("room:1", { state: { name: "Ana" } });
    await until(() => ra.sentState.length === 1);
    let opens = 0;
    const rv = relay();
    const ch = encryptedChannels(rv.src, { user: "vic", key: (_r, e) => (e !== undefined && opens++, { epoch: 3, key: k3 }) }).channel<unknown, { name: string }>("room:1");
    const ana = { id: "m-ana", user: "ana", self: false, state: ra.sentState[0] };
    rv.setMembers([ana]);
    await until(() => ch.members()[0]?.state);
    rv.setMembers([ana]); // same state: the cache answers
    await sleep(20);
    expect(opens).toBe(1);
    rv.setMembers([]); // she left: her entry goes
    rv.setMembers([ana]); // back with the same ciphertext: opened again, not served from a stale cache
    await until(() => opens === 2 && ch.members()[0]?.state);
  });

  it("refuses a missing user id (never taken from the shard)", () => {
    expect(() => encryptedChannels(relay().src, { user: "" as string, key: () => null })).toThrow("user");
    expect(() => encryptedChannels(relay().src, { key: () => null } as never)).toThrow("user");
  });
});
