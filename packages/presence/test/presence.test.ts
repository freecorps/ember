// Presence over the client's fake server (feature "ephemeral"): members, typing (with expiry), throttled cursors,
// late joiners, and the payload validators the shard checks.
import { EmberClient } from "@freecorps/ember-client";
import { multiTab } from "@freecorps/ember-client/multitab";
import { FakeBrowser, FakeEmberServer } from "@freecorps/ember-client/testing";
import { checkChannelValue, defineApp } from "@freecorps/ember-server";
import { v } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Presence, presenceChannel, presenceMessage } from "../src/index.ts";

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const x of open.splice(0)) x.close();
});

const until = (cond: () => unknown, timeout = 2000) =>
  vi.waitFor(
    () => {
      if (!cond()) throw new Error("condition not met");
    },
    { timeout, interval: 2 },
  );

function setup() {
  const server = new FakeEmberServer({ ephemeral: true });
  const client = (user: string) => {
    const c = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "room:1", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${user}` });
    open.push(c);
    return c;
  };
  const presence = <S = unknown>(c: EmberClient, opts: ConstructorParameters<typeof Presence<S>>[2] = {}) => {
    const p = new Presence<S>(c, "room:1", opts);
    open.push(p);
    return p;
  };
  const pubs = () => server.history.flatMap((ws) => ws.sent).filter((m) => typeof m === "object" && m.t === "pub");
  return { server, client, presence, pubs };
}

describe("Presence", () => {
  it("a cursor that JSON cannot carry is refused at the call, throttled or not (#691)", async () => {
    const { client, presence, pubs } = setup();
    const a = presence(client("ana"), { cursorThrottleMs: 20 });
    await until(() => a.members().length === 1);
    const bad = () => a.moveCursor({ at: new Date(7) } as never);
    const refused = expect.objectContaining({ code: "bad_args", message: "Cannot convert Date to JSON (at cursor.at): give its getTime() or toISOString()" });
    expect(bad).toThrow(refused);
    a.moveCursor({ x: 1, y: 1 });
    expect(bad).toThrow(refused);
    await new Promise((r) => setTimeout(r, 40));
    expect(pubs().map((m) => (m as { data: { at: unknown } }).data.at)).toEqual([{ x: 1, y: 1 }]);
  });

  it("members of the room, with their state; a member that leaves goes", async () => {
    const { client, presence } = setup();
    const a = presence<{ name: string }>(client("ana"), { state: { name: "Ana" } });
    const bc = client("bia");
    const b = presence<{ name: string }>(bc, { state: { name: "Bia" } });
    await until(() => a.members().length === 2 && b.members().length === 2);
    expect(a.members().map((m) => [m.user, m.state?.name, m.self])).toEqual([
      ["ana", "Ana", true],
      ["bia", "Bia", false],
    ]);
    let changes = 0;
    a.subscribeMembers(() => changes++);
    b.setState({ name: "Bia B." });
    await until(() => a.members().find((m) => m.user === "bia")?.state?.name === "Bia B.");
    bc.close();
    await until(() => a.members().length === 1);
    expect(changes).toBeGreaterThanOrEqual(2);
  });

  it("typing: on, refreshed, off; expires when not refreshed; its own indicator is not listed", async () => {
    const { client, presence } = setup();
    const a = presence(client("ana"), { typingTimeoutMs: 300 });
    const b = presence(client("bia"), { typingTimeoutMs: 300 });
    await until(() => a.status() === "joined" && b.status() === "joined" && a.members().length === 2);
    b.setTyping(true);
    await until(() => a.typing().length === 1);
    expect(a.typing()[0]).toMatchObject({ user: "bia", key: b.key });
    expect(b.typing()).toEqual([]);
    // Still typing after the timeout: refreshed at half of it.
    await new Promise((r) => setTimeout(r, 420));
    expect(a.typing()).toHaveLength(1);
    b.setTyping(false);
    await until(() => a.typing().length === 0);
    // A sender that vanishes without "off": the indicator expires.
    b.setTyping(true);
    await until(() => a.typing().length === 1);
    const internal = b as unknown as { typingTimer: ReturnType<typeof setTimeout> | null };
    if (internal.typingTimer) clearTimeout(internal.typingTimer);
    internal.typingTimer = null;
    await until(() => a.typing().length === 0, 2_000);
  });

  it("cursors are throttled (the last position always goes); a late joiner gets them; a leaving member's cursor goes", async () => {
    const { client, presence, pubs } = setup();
    const a = presence(client("ana"), { cursorThrottleMs: 120 });
    const bc = client("bia");
    const b = presence(bc, { cursorThrottleMs: 120 });
    await until(() => a.members().length === 2 && b.members().length === 2);
    let renders = 0;
    a.subscribeCursors(() => renders++);
    let memberChanges = 0;
    a.subscribeMembers(() => memberChanges++);
    for (let i = 0; i <= 20; i++) b.moveCursor({ x: i, y: i });
    await until(() => a.cursors()[0]?.at.x === 20);
    const sent = pubs().filter((m) => (m as { data: { k: string } }).data.k === "cursor");
    expect(sent.length).toBeLessThanOrEqual(2);
    expect(renders).toBeLessThanOrEqual(2);
    expect(memberChanges).toBe(0); // a cursor never touches the member list
    // A late joiner learns where b's cursor is.
    const c = presence(client("caio"));
    await until(() => c.cursors()[0]?.at.x === 20);
    bc.close();
    await until(() => a.cursors().length === 0 && c.cursors().length === 0);
  });

  it("the payload validators: typing and cursor messages, a custom cursor", () => {
    expect(presenceMessage().shape.kind).toBe("union");
    const app = defineApp({ channels: { "room:*": presenceChannel({ authorize: () => true, state: v.object({ name: v.string() }), cursor: v.object({ x: v.number(), y: v.number(), page: v.string() }) }) } });
    const def = app.channels["room:*"]!;
    expect(checkChannelValue(def, "payload", { k: "typing", key: "k", on: true })).toBeNull();
    expect(checkChannelValue(def, "payload", { k: "cursor", key: "k", at: null })).toBeNull();
    expect(checkChannelValue(def, "payload", { k: "cursor", key: "k", at: { x: 1, y: 2, page: "/a" } })).toBeNull();
    expect(checkChannelValue(def, "payload", { k: "cursor", key: "k", at: { x: 1, y: 2 } })).not.toBeNull();
    expect(checkChannelValue(def, "payload", { k: "shout", key: "k" })).not.toBeNull();
    expect(checkChannelValue(def, "payload", { k: "typing", key: "x".repeat(65), on: true })).not.toBeNull();
    expect(checkChannelValue(def, "state", { name: "Ana" })).toBeNull();
    expect(checkChannelValue(def, "state", { name: 1 })).not.toBeNull();
  });

  describe("cursors, and what was not heard or said while a new token source had not answered (#690)", () => {
    const at = { x: 1, y: 2 };
    /** `c` waits for a new source; the returned function gives it `user`'s token. */
    const wait = (c: EmberClient) => {
      let answer!: (t: string | null) => void;
      const token = new Promise<string | null>((r) => (answer = r));
      c.setAuth(() => token);
      return (user: string | null) => answer(user && `user:${user}`);
    };

    it("one that left the surface meanwhile is gone; one that rests is shown again when it moves", async () => {
      const { client, presence } = setup();
      const ca = client("ana");
      const a = presence(ca);
      const [b, z] = [presence(client("bia")), presence(client("zoe"))];
      await until(() => a.members().length === 3);
      a.moveCursor(at);
      b.moveCursor(at);
      z.moveCursor(at);
      await until(() => a.cursors().length === 2 && b.cursors().length === 2);
      const answer = wait(ca);
      b.moveCursor(null);
      await until(() => z.cursors().length === 1);
      answer("ana");
      await until(() => a.status() === "joined");
      expect(a.cursors()).toEqual([]);
      z.moveCursor({ x: 3, y: 3 });
      await until(() => a.cursors().length === 1);
      expect(a.cursors()[0]).toMatchObject({ user: "zoe", at: { x: 3, y: 3 } });
      // Its own never left the others.
      expect(z.cursors().map((c) => c.user)).toEqual(["ana"]);
    });

    it("a cursor that JSON cannot carry is refused at the call here too, and the one before it stays (#691)", async () => {
      const { client, presence } = setup();
      const ca = client("ana");
      const a = presence(ca, { cursorThrottleMs: 0 });
      const b = presence(client("bia"));
      await until(() => a.members().length === 2 && b.members().length === 2);
      const answer = wait(ca);
      a.moveCursor(at);
      expect(() => a.moveCursor({ at: new Date(7) } as never)).toThrow(expect.objectContaining({ code: "bad_args" }));
      answer("caio");
      await until(() => b.cursors().length === 1);
      expect(b.cursors()[0]).toMatchObject({ user: "caio", at });
    });

    it("on another socket, the ones that rest come back by themselves", async () => {
      const { server, client, presence } = setup();
      const ca = client("ana");
      const a = presence(ca);
      const b = presence(client("bia"));
      await until(() => a.members().length === 2 && b.members().length === 2);
      b.moveCursor(at);
      await until(() => a.cursors().length === 1);
      server.history[0]!.drop();
      await until(() => server.history.length === 3 && a.status() === "joined");
      await until(() => a.cursors().length === 1);
    });

    it.each(["ana", "eve", null])("an instance closed meanwhile, another one still in the room: the others lose its cursor once the channel is back (as %s)", async (next) => {
      const { client, presence } = setup();
      const ca = client("ana");
      const [a1, a2, a3] = [presence(ca), presence(ca), presence(ca)];
      const b = presence(client("bia"));
      await until(() => b.members().length === 2 && a2.members().length === 2);
      for (const x of [a1, a2, a3]) x.moveCursor(at);
      await until(() => b.cursors().length === 3);
      const answer = wait(ca);
      a1.close();
      // (It was to say that `a1` is gone, too.)
      a2.close();
      answer(next);
      await until(() => a3.status() === "joined");
      await until(() => b.cursors().length === 1);
      expect(b.cursors()[0]).toMatchObject({ key: a3.key });
    });

    it("another user on a member's socket: what the one before had there goes, though nobody says so", async () => {
      const { server, client, presence } = setup();
      const ca = client("ana");
      const b = presence(client("bia"));
      const ch = ca.channel("room:1");
      await until(() => b.members().length === 2);
      ch.publish({ k: "cursor", key: "k", at });
      ch.publish({ k: "typing", key: "k", on: true });
      await until(() => b.cursors().length === 1 && b.typing().length === 1);
      ca.setAuth(() => "user:eve");
      await until(() => b.members().some((m) => m.user === "eve"));
      expect([b.cursors(), b.typing(), server.history.length]).toEqual([[], [], 2]);
    });

    it("the last one closed meanwhile leaves the room, and is not in it again to say so", async () => {
      const { client, presence, pubs } = setup();
      const ca = client("ana");
      const a = presence(ca);
      const b = presence(client("bia"));
      await until(() => b.members().length === 2 && a.members().length === 2);
      a.moveCursor(at);
      await until(() => b.cursors().length === 1);
      const answer = wait(ca);
      const before = pubs().length;
      a.close();
      await until(() => b.members().length === 1 && b.cursors().length === 0);
      answer("ana");
      await new Promise((r) => setTimeout(r, 30));
      expect([b.members().length, pubs().length]).toEqual([1, before]);
    });
  });

  // Real time, with limits that no slow machine passes (the hub's own timers: `packages/client/test/channels.test.ts`).
  it("a tab that crashes while another shares its member (`multiTab`): its cursor goes, the other's stays (#808)", async () => {
    const { server, client } = setup();
    const browser = new FakeBrowser();
    const tab = () => {
      const t = browser.tab();
      const c = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "room:1", auth: () => "user:ana", multiTab: multiTab({ locks: t.locks, BroadcastChannel: t.BroadcastChannel, lifecycle: false, openTimeoutMs: 60_000, clientIdTimeoutMs: 100 }) });
      open.push(c);
      return { t, c };
    };
    const one = tab();
    await until(() => one.c.tabRole === "leader");
    const two = tab();
    const [p1, p2, w] = [one.c, two.c, client("bia")].map((c) => new Presence(c, "room:1", { cursorThrottleMs: 0 }));
    open.push(p1!, p2!, w!);
    await until(() => [p1, p2, w].every((p) => p!.status() === "joined") && w!.members().length === 2);
    p1!.moveCursor({ x: 1, y: 1 });
    p2!.moveCursor({ x: 2, y: 2 });
    await until(() => w!.cursors().length === 2 && p1!.cursors().length === 1);
    two.t.crash();
    await until(() => w!.cursors().length === 1 && p1!.cursors().length === 0);
    expect([w!.cursors()[0]!.key, w!.members().length]).toEqual([p1!.key, 2]);
  });
});
