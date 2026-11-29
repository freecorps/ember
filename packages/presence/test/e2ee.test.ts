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
    const p = new Presence<{ name: string }>(encryptedChannels(c, { key: (_room, epoch) => (epoch === undefined || epoch === 3 ? { epoch: 3, key } : null) }), "room:1", state ? { state } : {});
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
