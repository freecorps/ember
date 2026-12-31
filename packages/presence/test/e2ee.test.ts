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
  const client = (user: string) => {
    const c = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "room:1", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${user}` });
    open.push(c);
    return c;
  };
  const source = (c: EmberClient, user = "ana", key: Uint8Array = roomKey) => encryptedChannels(c, { user, key: (_room, epoch) => (epoch === undefined || epoch === 3 ? { epoch: 3, key } : null) });
  const presence = (user: string, key: Uint8Array, state?: { name: string }) => {
    const p = new Presence<{ name: string }>(source(client(user), user, key), "room:1", state ? { state } : {});
    open.push(p);
    return p;
  };
  const wire = () => JSON.stringify(server.history.flatMap((ws) => ws.sent));
  return { presence, wire, source, ana: () => client("ana") };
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

  it("a payload and a state carry what a plain channel does, and refuse the rest at the call (#691)", async () => {
    const { presence } = setup();
    const x = { bytes: Uint8Array.of(1, 2), n: 5n, z: -0 };
    const a = presence("ana", roomKey, { name: "Ana", ...x } as never);
    const b = presence("bia", roomKey);
    await until(() => b.members().some((m) => m.state?.name));
    expect(b.members().find((m) => m.state?.name)!.state).toEqual({ name: "Ana", ...x });
    a.moveCursor(x as never);
    await until(() => b.cursors().length === 1);
    expect(b.cursors()[0]!.at).toEqual(x);
    const refused = (path: string) => expect.objectContaining({ code: "bad_args", message: `Cannot convert Map to JSON (at ${path}): give Object.fromEntries(map) or [...map]` });
    expect(() => a.setState({ m: new Map() } as never)).toThrow(refused("state.m"));
    expect(() => presence("caio", roomKey, { m: new Map() } as never)).toThrow(refused("state.m"));
    const raw = encryptedChannels({ channel: () => ({ onChange: () => () => {}, status: () => "joined", subscribe: () => () => {}, members: () => [] }) } as never, { user: "ana", key: () => ({ epoch: 3, key: roomKey }) }).channel("room:1");
    expect(() => raw.publish({ m: new Map() })).toThrow(refused("data.m"));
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

  describe("one of two instances over a room closes, and the member stays (#808)", () => {
    const at = { x: 1, y: 2 };
    /** Ana's two instances, each with an `encryptedChannels` of its own or one for both, and Bia, who sees both cursors. */
    async function two(shared: boolean) {
      const { presence, ana, source } = setup();
      const c = ana();
      const one = source(c);
      const [p1, p2] = [one, shared ? one : source(c)].map((x) => new Presence(x, "room:1"));
      const b = presence("bia", roomKey);
      open.push(p1!, p2!);
      await until(() => b.members().length === 2 && p2!.status() === "joined");
      for (const p of [p1!, p2!]) p.moveCursor(at);
      await until(() => b.cursors().length === 2);
      let answer!: (t: string) => void;
      const wait = () => c.setAuth(() => new Promise<string>((r) => (answer = r)));
      return { p1: p1!, p2: p2!, b, wait, answer: () => answer("user:ana") };
    }

    it.each([true, false])("and `setAuth` comes in the same turn, before anything can be sealed (one source for both: %s)", async (shared) => {
      const { p1, p2, b, wait, answer } = await two(shared);
      p1.close();
      wait();
      await new Promise((r) => setTimeout(r, 20)); // (time to seal)
      answer();
      await until(() => p2.status() === "joined" && b.cursors().length === 1);
      expect(b.cursors()[0]!.key).toBe(p2.key);
    });

    it.each([true, false])("while the channel waits (one source for both: %s)", async (shared) => {
      const { p1, p2, b, wait, answer } = await two(shared);
      wait();
      p1.close();
      answer();
      await until(() => p2.status() === "joined" && b.cursors().length === 1);
      expect(b.cursors()[0]!.key).toBe(p2.key);
    });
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
    const ch = encryptedChannels(rv.src, { user: "vic", key: ring, epochGraceMs: 250 }).channel("room:1");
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
    await sleep(300);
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

// Second review round: the epoch rules hold across rotations seen mid-flight.
describe("encrypted presence across a rotation", () => {
  const sealWith = async (epoch: number, key: Uint8Array, user: string, what: "msg" | "state", value: unknown) => {
    const r = relay();
    const ch = encryptedChannels(r.src, { user, key: () => ({ epoch, key }) }).channel("room:1", what === "state" ? { state: value } : {});
    if (what === "msg") ch.publish(value);
    await until(() => (what === "msg" ? r.sentMsg : r.sentState).length === 1);
    return (what === "msg" ? r.sentMsg : r.sentState)[0];
  };

  it("a message admitted under the old epoch is dropped if the rotation lands while it opens (grace 0)", async () => {
    let current = 2;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const ring = async (_r: string, e?: number) => {
      if (e === undefined) return current === 3 ? { epoch: 3, key: k3 } : { epoch: 2, key: k2 };
      if (e === 2) return await slow.then(() => ({ epoch: 2, key: k2 }));
      return e === 3 && current === 3 ? { epoch: 3, key: k3 } : null;
    };
    const old = await sealWith(2, k2, "bia", "msg", { n: "old" });
    const fresh = await sealWith(3, k3, "ana", "msg", { n: "new" });
    const rv = relay();
    const got: unknown[] = [];
    encryptedChannels(rv.src, { user: "vic", key: ring, epochGraceMs: 0 }).channel("room:1").subscribe((m) => got.push(m.data));
    rv.deliver({ data: old, from: "m-b", user: "bia" }); // admitted (epoch 2 is current), its key lookup hangs
    await sleep(10);
    current = 3;
    rv.deliver({ data: fresh, from: "m-a", user: "ana" }); // the rotation is seen
    await until(() => got.length === 1);
    release();
    await sleep(30);
    expect(got).toEqual([{ n: "new" }]);
  });

  it("a reseal whose key lookup fails is tried again on the next event", async () => {
    let current = 2;
    /** Fails the n-th lookup of the current key from now (1: the next one). */
    let failIn = 0;
    const ring = (_r: string, e?: number) => {
      if (e === undefined && failIn > 0 && --failIn === 0) throw new Error("keyring busy");
      const ep = e ?? current;
      return ep === 3 && current === 3 ? { epoch: 3, key: k3 } : ep === 2 ? { epoch: 2, key: k2 } : null;
    };
    const ra = relay();
    const ch = encryptedChannels(ra.src, { user: "ana", key: ring }).channel("room:1", { state: { name: "Ana" } });
    ch.subscribe(() => undefined);
    await until(() => ra.sentState.length === 1);
    expect(ra.sentState[0].c.startsWith("2.")).toBe(true);
    current = 3;
    const m1 = await sealWith(3, k3, "bia", "msg", { a: 1 });
    const m2 = await sealWith(3, k3, "bia", "msg", { a: 2 });
    // The open of m1 looks the current key up first (1), then the reseal it triggers does (2): that one fails.
    failIn = 2;
    ra.deliver({ data: m1, from: "m-b", user: "bia" });
    await sleep(30);
    expect(ra.sentState.some((x: { c: string }) => x.c.startsWith("3."))).toBe(false);
    ra.deliver({ data: m2, from: "m-b", user: "bia" }); // the next event tries the reseal again
    await until(() => ra.sentState.some((x: { c: string }) => x.c.startsWith("3.")));
  });

  it("a state that did not open under the old epoch opens once this client has the new one", async () => {
    let current = 2;
    const ring = (_r: string, e?: number) => {
      const ep = e ?? current;
      return ep === 3 && current === 3 ? { epoch: 3, key: k3 } : ep === 2 ? { epoch: 2, key: k2 } : null;
    };
    const bia = await sealWith(3, k3, "bia", "state", { name: "Bia" });
    const rv = relay();
    const ch = encryptedChannels(rv.src, { user: "vic", key: ring }).channel<unknown, { name: string }>("room:1");
    rv.setMembers([{ id: "m-b", user: "bia", self: false, state: bia }]);
    await sleep(20);
    expect(ch.members()[0]?.state).toBeUndefined();
    current = 3;
    ch.publish({ hello: 1 }); // this client's own seal sees epoch 3
    await until(() => ch.members()[0]?.state);
    expect(ch.members()[0]?.state).toEqual({ name: "Bia" });
  });

  it("a previous-epoch state stops showing when the grace ends, and listeners hear it", async () => {
    let current = 2;
    const ring = (_r: string, e?: number) => {
      const ep = e ?? current;
      return ep === 3 && current === 3 ? { epoch: 3, key: k3 } : ep === 2 ? { epoch: 2, key: k2 } : null;
    };
    const bia = await sealWith(2, k2, "bia", "state", { name: "Bia" });
    const rv = relay();
    const ch = encryptedChannels(rv.src, { user: "vic", key: ring, epochGraceMs: 200 }).channel<unknown, { name: string }>("room:1");
    let changes = 0;
    ch.onChange(() => changes++);
    rv.setMembers([{ id: "m-b", user: "bia", self: false, state: bia }]);
    await until(() => ch.members()[0]?.state);
    current = 3;
    ch.publish({ x: 1 }); // the rotation is seen
    await sleep(20);
    expect(ch.members()[0]?.state).toEqual({ name: "Bia" }); // inside the grace
    const before = changes;
    await until(() => ch.members()[0]?.state === undefined);
    expect(changes).toBeGreaterThan(before);
    expect(ch.members()[0]?.state).toBeUndefined();
  });

  it("an outgoing message that sees the rotation reseals this client's own state", async () => {
    let current = 2;
    const ring = (_r: string, e?: number) => {
      const ep = e ?? current;
      return ep === 3 && current === 3 ? { epoch: 3, key: k3 } : ep === 2 ? { epoch: 2, key: k2 } : null;
    };
    const ra = relay();
    const ch = encryptedChannels(ra.src, { user: "ana", key: ring }).channel("room:1", { state: { name: "Ana" } });
    await until(() => ra.sentState.length === 1);
    current = 3;
    ch.publish({ cursor: 1 });
    await until(() => ra.sentState.some((x: { c: string }) => x.c.startsWith("3.")));
  });

  it("what it says once it is gone is sealed ahead: again after a rotation, and later when there was no key", async () => {
    let current = 0;
    const ring = (_r: string, e?: number) => {
      const ep = e ?? current;
      return ep === 3 ? { epoch: 3, key: k3 } : ep === 2 ? { epoch: 2, key: k2 } : null;
    };
    const ra = relay();
    const words: Array<string | undefined> = [];
    const src = { channel: (n: string) => ({ ...ra.src.channel(n), lastWord: (d: { c: string } | undefined) => void words.push(d?.c.split(".")[0]) }) } as never;
    const ch = encryptedChannels(src, { user: "ana", key: ring }).channel("room:1");
    ch.lastWord!({ gone: 1 });
    ch.publish({ x: 1 });
    await sleep(20);
    expect(words).toEqual([]);
    current = 2;
    ch.publish({ x: 2 });
    await until(() => words.length === 1);
    current = 3;
    ch.publish({ x: 3 });
    await until(() => words.length === 2);
    ch.lastWord!(undefined);
    await until(() => words.length === 3);
    expect(words).toEqual(["2", "3", undefined]);
  });

  it("a key lookup that keeps failing after a rotation does not spin (bounded calls)", async () => {
    let current = 2;
    let calls = 0;
    const ring = (_r: string, e?: number) => {
      if (e === undefined) {
        calls++;
        if (current === 3) throw new Error("keyring down");
        return { epoch: 2, key: k2 };
      }
      return e === 3 ? { epoch: 3, key: k3 } : e === 2 ? { epoch: 2, key: k2 } : null;
    };
    const ra = relay();
    const ch = encryptedChannels(ra.src, { user: "ana", key: ring }).channel("room:1", { state: { name: "Ana" } });
    await until(() => ra.sentState.length === 1);
    current = 3;
    ch.publish({ x: 1 });
    await sleep(100);
    expect(calls).toBeLessThan(10);
  });

  it("leave() sends what publish accepted before it (a cursor removal on close), then leaves", async () => {
    const r = relay();
    let rawLeft = false;
    const sentBeforeLeave: number[] = [];
    const src = { channel: (n: string) => ({ ...r.src.channel(n), publish: (d: unknown) => (sentBeforeLeave.push(rawLeft ? 0 : 1), r.sentMsg.push(d), !rawLeft), leave: () => void (rawLeft = true) }) } as never;
    const ch = encryptedChannels(src, { user: "ana", key: () => ({ epoch: 3, key: k3 }) }).channel("room:1");
    expect(ch.publish({ k: "cursor", at: null })).toBe(true);
    ch.leave();
    expect(ch.publish({ late: 1 })).toBe(false);
    await until(() => rawLeft);
    expect(sentBeforeLeave).toEqual([1]);
  });
});
