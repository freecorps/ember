// `client.channel()` (feature "ephemeral") over the fake server: members and messages, handles of one channel, joins
// again on a new socket and after an identity change, an older runtime, the keep-alive ping of a listening socket, and
// the multiTab leader (one join for the tabs of a group, messages handed between them, the last tab out leaves), whose
// cases run on simulated time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gate, holdOpening, makeClient, messagesServer, tick, until } from "./helpers.ts";
import { elapse, hubLoadTracker, until as untilSimulated, useRealTime, useSimulatedTime } from "./sim-time.ts";
import { FakeBrowser, FakeEmberServer, type FakeServerOptions, type FakeSocket, type FakeTab } from "../src/testing.ts";
import type { ConnectivityEvent } from "../src/connectivity.ts";
import { unsafeRef, type ChannelMessage, type EmberClient } from "../src/index.ts";
import type { MultiTabOptions } from "../src/multitab.ts";

const open: EmberClient[] = [];
// Closed once no test runs: of those side by side, the first to end would close the others' clients.
let running = 0;
beforeEach(() => void running++);
afterEach(() => {
  if (--running === 0) for (const c of open.splice(0)) c.close();
});

const server = (opts: Parameters<typeof messagesServer>[0] = {}) =>
  messagesServer({ ephemeral: { authorize: (identity, name) => name !== "vip" || identity?.subject === "ana" }, ...opts });

function client(s: ReturnType<typeof server>, token: string | null, opts: Parameters<typeof makeClient>[1] = {}) {
  let current = token;
  const c = makeClient(s, { auth: () => current, ...opts });
  open.push(c);
  return Object.assign(c, {
    signIn(next: string | null) {
      current = next;
      c.setAuth(() => current);
    },
  });
}

const sent = (s: { history: FakeSocket[] }, t: string) => s.history.flatMap((ws) => ws.sent).filter((m) => typeof m === "object" && m.t === t);

describe("client.channel()", () => {
  it("another user signs in on the open socket: in the channel again as them, though nobody may be in it", async () => {
    const s = messagesServer({ ephemeral: { authorize: (identity, name) => identity !== null && (name !== "vip" || identity.subject === "ana") } });
    const a = client(s, "user:ana");
    const [room, vip] = [a.channel("room:1"), a.channel("vip")];
    const seen: string[] = [];
    room.onChange(() => seen.push(room.status()));
    await until(() => room.status() === "joined" && vip.status() === "joined");
    seen.length = 0;
    a.signIn("user:bia");
    await until(() => room.members()[0]?.user === "bia" && vip.status() === "refused");
    await tick(5);
    expect([room.status(), room.members().length, vip.members()]).toEqual(["joined", 1, []]);
    expect(seen).not.toContain("refused");
    expect(s.history).toHaveLength(1);
  });

  it("data and state that JSON does not carry are refused at the call; nothing is sent (#691)", async () => {
    const s = server();
    const a = client(s, "user:ana");
    const at = new Date(0);
    const refused = (path: string) => expect.objectContaining({ code: "bad_args", message: `Cannot convert Date to JSON (at ${path}): give its getTime() or toISOString()` });
    expect(() => a.channel("room:1", { state: { at } })).toThrow(refused("state.at"));
    const room = a.channel<unknown, unknown>("room:1", { state: { n: 1 } });
    // Before it is joined too: the state would wait for the socket, and fail there.
    expect(() => room.setState({ at })).toThrow(refused("state.at"));
    expect(() => room.publish([{ at }])).toThrow(refused("data[0].at"));
    await until(() => room.status() === "joined");
    expect(room.members()).toMatchObject([{ state: { n: 1 } }]);
    expect(() => room.publish(at)).toThrow(refused("data"));
    expect(sent(s, "pub")).toEqual([]);
    expect(sent(s, "join")).toHaveLength(1);
  });

  it("members and messages between two clients; publish needs to be joined; state updates", async () => {
    const s = server();
    const a = client(s, "user:ana");
    const b = client(s, "user:bia");
    const ca = a.channel<string, { color: string }>("room:1", { state: { color: "red" } });
    const got: ChannelMessage<string>[] = [];
    const cb = b.channel<string, { color: string }>("room:1");
    cb.subscribe((m) => got.push(m));
    expect(ca.publish("too early")).toBe(false);
    await until(() => ca.status() === "joined" && cb.status() === "joined");
    await until(() => ca.members().length === 2);
    expect(ca.members().map((m) => [m.user, m.self, m.state])).toEqual([
      ["ana", true, { color: "red" }],
      ["bia", false, undefined],
    ]);
    expect(ca.publish("hi")).toBe(true);
    await until(() => got.length === 1);
    expect(got[0]).toEqual({ data: "hi", from: ca.self(), user: "ana" });
    let changes = 0;
    cb.onChange(() => changes++);
    ca.setState({ color: "blue" });
    await until(() => cb.members().find((m) => m.user === "ana")?.state?.color === "blue");
    expect(changes).toBeGreaterThan(0);
  });

  it("handles of one channel share it; it is left when the last one leaves", async () => {
    const s = server();
    const a = client(s, "user:ana");
    const h1 = a.channel("room:2");
    const h2 = a.channel("room:2");
    await until(() => h2.status() === "joined");
    expect(sent(s, "join")).toHaveLength(1);
    h1.leave();
    expect(h1.status()).toBe("closed");
    expect(h2.status()).toBe("joined");
    await tick(5);
    expect(sent(s, "leave")).toHaveLength(0);
    h2.leave();
    await until(() => sent(s, "leave").length === 1);
  });

  it("joins again (with its state) on a new socket; refused channels try again after an identity change", async () => {
    const s = server();
    const a = client(s, "user:bia");
    const room = a.channel("room:3", { state: { n: 1 } });
    const vip = a.channel("vip");
    await until(() => room.status() === "joined" && vip.status() === "refused");
    expect(vip.error()?.code).toBe("channel_denied");
    s.history.at(-1)!.drop();
    await until(() => room.status() === "connecting");
    await until(() => room.status() === "joined" && s.history.length === 2);
    // On the new socket (not by its order among the channels' joins).
    expect(s.history[1]!.sent.filter((m) => typeof m === "object" && m.t === "join" && m.ch === "room:3")).toEqual([{ t: "join", ch: "room:3", state: { n: 1 }, ref: expect.any(Number) }]);
    a.signIn("user:ana");
    await until(() => vip.status() === "joined");
    expect(vip.members().map((m) => m.user)).toEqual(["ana"]);
    a.signIn(null);
    await until(() => vip.status() === "refused");
  });

  it("self() is the member id only while joined: not the dropped socket's while it reconnects", async () => {
    const s = server();
    const a = client(s, "user:ana");
    const ch = a.channel("room:self");
    await until(() => ch.status() === "joined");
    const first = ch.self();
    expect(first).toBe(s.history[0]!.memberId);
    s.refuseConnections = 1_000;
    s.history[0]!.drop();
    await until(() => ch.status() === "connecting");
    expect(ch.self()).toBeNull();
    // The member list stays until the next socket's `joined`.
    expect(ch.members().map((m) => m.user)).toEqual(["ana"]);
    s.refuseConnections = 0;
    await until(() => ch.status() === "joined");
    expect(ch.self()).toBe(s.history.at(-1)!.memberId);
    expect(ch.self()).not.toBe(first);
  });

  it("a state update the shard refused is not sent again on the next socket: the one it accepted is", async () => {
    const s = server({
      ephemeral: {
        authorize: () => true,
        state: (st) => (typeof (st as { color?: unknown } | undefined)?.color === "string" ? undefined : "invalid_state"),
      },
    });
    const a = client(s, "user:ana");
    const ch = a.channel<unknown, { color: unknown }>("room:st", { state: { color: "red" } });
    await until(() => ch.status() === "joined");
    ch.setState({ color: 42 });
    await until(() => ch.error()?.code === "invalid_state");
    expect(ch.status()).toBe("joined");
    const joins = (ws: FakeSocket) => ws.sent.filter((m) => typeof m === "object" && m.t === "join").map((m) => (m as { state?: unknown }).state);
    s.history[0]!.drop();
    await until(() => ch.status() === "joined" && s.history.length === 2);
    expect(joins(s.history[1]!)).toEqual([{ color: "red" }]);
    expect(ch.members()[0]!.state).toEqual({ color: "red" });

    // One made while there is no socket has not been tried: it goes out on the next one.
    s.refuseConnections = 1_000;
    s.history[1]!.drop();
    await until(() => ch.status() === "connecting");
    ch.setState({ color: "green" });
    s.refuseConnections = 0;
    await until(() => ch.status() === "joined" && ch.members()[0]?.state?.color === "green");
    expect(joins(s.history.at(-1)!)).toEqual([{ color: "green" }]);

    // Refused on a new socket (so not in: `left`): in again with the one the shard accepted last.
    s.refuseConnections = 1_000;
    s.history.at(-1)!.drop();
    await until(() => ch.status() === "connecting");
    ch.setState({ color: null });
    s.refuseConnections = 0;
    await until(() => joins(s.history.at(-1)!).length === 2 && ch.status() === "joined");
    expect(joins(s.history.at(-1)!)).toEqual([{ color: null }, { color: "green" }]);
    expect(ch.members()[0]!.state).toEqual({ color: "green" });
  });

  it("unsupported on an older runtime, joined once a socket speaks ephemeral", async () => {
    const s = messagesServer();
    const a = client(s, "user:ana");
    const ch = a.channel("room:up");
    await until(() => ch.status() === "unsupported");
    (s as unknown as { opts: FakeServerOptions }).opts.ephemeral = true;
    s.history.at(-1)!.drop();
    await until(() => ch.status() === "joined");
    expect(ch.error()).toBeNull();
    expect(ch.self()).toBe(s.history.at(-1)!.memberId);
  });

  it("a heartbeat interval above the channel keepalive: the first ping moves up to it once a channel joins", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const s = server();
      const a = client(s, "user:ana", { heartbeat: { intervalMs: 200_000, timeoutMs: 10_000 } });
      const ch = a.channel("room:hb");
      await vi.advanceTimersByTimeAsync(20);
      expect(ch.status()).toBe("joined");
      const pings = () => s.history[0]!.sent.filter((m) => m === "ping").length;
      await vi.advanceTimersByTimeAsync(29_000);
      expect(pings()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(pings()).toBe(1);
      a.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("channel frames that arrived compressed under the identity before an auth are dropped; the channel is joined again", async () => {
    // A compressed frame decodes asynchronously: here it waits on `gate`, so the `auth` surely goes out meanwhile.
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const Real = globalThis.DecompressionStream;
    class Gated {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<Uint8Array>;
      constructor() {
        const ts = new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, c) {
            await gate;
            c.enqueue(chunk);
          },
        });
        this.readable = ts.readable;
        this.writable = ts.writable;
      }
    }
    globalThis.DecompressionStream = Gated as unknown as typeof DecompressionStream;
    try {
      const s = server();
      const a = client(s, "user:ana");
      const b = client(s, "user:bia");
      const ca = a.channel<string>("room:z");
      const cb = b.channel<string>("room:z");
      const got: string[] = [];
      ca.subscribe((m) => got.push(m.data));
      await until(() => ca.status() === "joined" && cb.status() === "joined" && ca.members().length === 2);
      const ws = s.history.find((x) => x.identity?.subject === "ana")!;
      const joinsBefore = ws.sent.filter((m) => typeof m === "object" && m.t === "join").length;
      // Sent to ana (a message, a member list) and compressed; decoded only once the socket runs as carl.
      const frame = JSON.stringify([
        { t: "msg", ch: "room:z", from: "m-bia", user: "bia", data: "for ana only" },
        { t: "members", ch: "room:z", join: [{ id: "m-x", user: "secret" }] },
      ]);
      ws.onmessage?.({ data: new TextEncoder().encode(frame).buffer });
      a.signIn("user:carl");
      await until(() => ws.sent.some((m) => typeof m === "object" && m.t === "auth"));
      open();
      await until(() => ws.sent.filter((m) => typeof m === "object" && m.t === "join").length > joinsBefore);
      await until(() => ca.members().some((m) => m.self && m.user === "carl"));
      expect(got).toEqual([]);
      expect(ca.members().map((m) => m.user).sort()).toEqual(["bia", "carl"]);
    } finally {
      globalThis.DecompressionStream = Real;
    }
  });

  describe("a token source given to `setAuth` that has not answered yet (#690)", () => {
    /** `a` with a source whose token comes with `answer`. */
    function pending(a: EmberClient) {
      let answer!: (token: string | null) => void;
      const token = new Promise<string | null>((r) => (answer = r));
      a.setAuth(() => token);
      return answer;
    }
    /** What the client sent about channels, and its `auth`s, in order. */
    const out = (ws: FakeSocket, from = 0) =>
      ws.sent.slice(from).flatMap((m) => (typeof m !== "object" ? [] : m.t === "auth" ? [`auth ${m.token}`] : m.t === "join" || m.t === "pub" || m.t === "leave" ? [`${m.t} ${m.ch}`] : []));
    const msg = (ch: string, data: string) => JSON.stringify({ t: "msg", ch, from: "m-x", user: "x", data });

    async function joined(token: string, name: string, opts: Parameters<typeof messagesServer>[0] = {}) {
      const s = server(opts);
      const a = client(s, token);
      const ch = a.channel<string, unknown>(name);
      const got: string[] = [];
      ch.subscribe((m) => got.push(m.data));
      await until(() => ch.status() === "joined");
      const ws = s.history[0]!;
      return { s, a, ch, got, ws, from: ws.sent.length };
    }

    it("`publish` sends nothing and says so; once in as the new user, it goes out as them", async () => {
      const { s, a, ch, ws, from } = await joined("user:ana", "room:1");
      const b = client(s, "user:zoe").channel<string>("room:1");
      const heard: Array<[string | null, string]> = [];
      b.subscribe((m) => heard.push([m.user, m.data]));
      await until(() => b.status() === "joined");
      const seen: string[] = [];
      ch.onChange(() => seen.push(ch.status()));
      const answer = pending(a);
      expect([ch.publish("whose?"), ch.status(), ch.self()]).toEqual([false, "connecting", null]);
      expect(seen).toEqual(["connecting"]);
      await tick(5);
      expect(out(ws, from)).toEqual([]);
      answer("user:bia");
      await until(() => ch.status() === "joined");
      expect(ch.members().map((m) => m.user).sort()).toEqual(["bia", "zoe"]);
      expect(ch.publish("hi")).toBe(true);
      await until(() => heard.length > 0);
      expect(heard).toEqual([["bia", "hi"]]);
      expect(out(ws, from)).toEqual(["auth null", "auth user:bia", "join room:1", "pub room:1"]);
    });

    it("a channel opened then joins once the socket is the new user's, and takes nothing that was the user before's", async () => {
      const { a, ch: old, got, ws, from } = await joined("user:ana", "vip");
      const answer = pending(a);
      const [vip, room] = [a.channel<string>("vip"), a.channel<string>("room:1")];
      const fresh: string[] = [];
      for (const c of [vip, room]) c.subscribe((m) => fresh.push(m.data));
      // The handle that was there keeps the list (it may be the same user's); one opened since never sees it.
      expect([old.members().length, vip.members()]).toEqual([1, []]);
      ws.deliver(msg("vip", "for ana"));
      ws.deliver(JSON.stringify({ t: "members", ch: "vip", join: [{ id: "m-y", user: "y" }] }));
      ws.deliver(JSON.stringify({ t: "joined", ch: "room:1", self: "m-0", members: [{ id: "m-0", user: "ana" }] }));
      await tick(5);
      expect([vip.status(), vip.members(), room.status(), room.members(), out(ws, from)]).toEqual(["connecting", [], "connecting", [], []]);
      answer("user:bia");
      await until(() => room.status() === "joined" && vip.status() === "refused");
      expect([room.members().map((m) => m.user), vip.members(), old.members(), vip.error()?.code]).toEqual([["bia"], [], [], "channel_denied"]);
      expect(out(ws, from)).toEqual(["auth null", "auth user:bia", "join vip", "join room:1"]);
      expect([got, fresh]).toEqual([[], []]);
      ws.deliver(msg("room:1", "for bia"));
      await until(() => fresh.length > 0);
      expect(fresh).toEqual(["for bia"]);
    });

    it("what the shard sent before it ran the `auth` is not taken either", async () => {
      const { a, ch, got, ws } = await joined("user:ana", "room:1");
      const late = a.channel("room:2");
      await until(() => late.status() === "joined");
      ws.hold();
      late.setState({ n: 1 }); // its `joined` (as ana) is still on its way below
      a.signIn("user:bia");
      await until(() => out(ws).includes("auth user:bia"));
      const again = a.channel<string>("room:1");
      again.subscribe((m) => got.push(m.data));
      late.leave();
      const reopened = a.channel("room:2");
      ws.held!.unshift(msg("room:1", "for ana"), JSON.stringify({ t: "left", ch: "room:1", code: "channel_denied", message: "nobody" }), JSON.stringify({ t: "err", ch: "room:1", code: "invalid_payload", message: "ana's" }));
      const lists: unknown[] = [];
      for (const c of [again, reopened]) c.onChange(() => lists.push([c.status(), c.error()?.code, ...c.members().filter((m) => m.self).map((m) => m.user)]));
      ws.release();
      await until(() => again.status() === "joined" && reopened.status() === "joined");
      expect(got).toEqual([]);
      expect(new Set(lists.map((x) => JSON.stringify(x)))).toEqual(new Set([JSON.stringify(["joined", undefined, "bia"])]));
      expect(ch.members().map((m) => m.user)).toEqual(["bia"]);
    });

    it("`setState` waits for it: the shard gets the state from the new user, and one it refuses goes back to the last", async () => {
      const { s, a, ch, ws, from } = await joined("user:ana", "room:1", { ephemeral: { authorize: () => true, state: (st) => (st === "bad" ? "invalid_state" : undefined) } });
      let answer = pending(a);
      ch.setState("new");
      await tick(5);
      expect(out(ws, from)).toEqual([]);
      answer("user:bia");
      await until(() => ch.status() === "joined");
      expect(ch.members().map((m) => [m.user, m.state])).toEqual([["bia", "new"]]);
      answer = pending(a);
      ch.setState("bad");
      answer("user:cai");
      await until(() => ch.status() === "joined");
      expect(ch.members().map((m) => [m.user, m.state])).toEqual([["cai", "new"]]);
      expect(ws.sent.flatMap((m) => (typeof m === "object" && m.t === "join" ? [m.state] : []))).toEqual([undefined, "new", "bad", "new"]);
      expect(s.history).toHaveLength(1);
    });

    it("too many joins at once: the shard keeps the member and says so; in again a second later", async () => {
      const { a, ch, ws } = await joined("user:ana", "room:1");
      ws.hold();
      a.signIn("user:bia");
      await until(() => out(ws).at(-1) === "join room:1" && ws.held!.length > 0);
      const { ref } = ws.sent.at(-1) as { ref: number };
      ws.held!.splice(0, ws.held!.length, JSON.stringify({ t: "err", ch: "room:1", code: "rate_limited", message: "slow down", ref }));
      ws.release();
      await until(() => ch.error()?.code === "rate_limited");
      expect([ch.status(), ch.publish("x")]).toEqual(["connecting", false]);
      await until(() => ch.status() === "joined", 3_000);
      expect(ch.members().map((m) => m.user)).toEqual(["bia"]);
    });

    const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify({ sub: "ana", ...claims })).toString("base64url")}.y`;
    it.each([
      ["the same token", { exp: 4e9 }, [], [1]],
      ["a renewed one", { exp: 5e9 }, ["auth"], [1]],
      // Who may read a channel may depend on it: as for another user.
      ["one of another org", { exp: 4e9, org: "b" }, ["auth"], [1, 0]],
    ])("it answers for the same user, with %s: in again, the list on the screen meanwhile unless it may be another's", async (_, claims, auths, shown) => {
      const { a, ch, ws, from } = await joined(jwt({ exp: 4e9 }), "room:1", { verify: () => ({ subject: "ana" }) });
      const lists: number[] = [];
      ch.onChange(() => lists.push(ch.members().length));
      const answer = pending(a);
      answer(jwt(claims));
      await until(() => ch.status() === "joined");
      expect([...new Set(lists)]).toEqual(shown);
      expect(out(ws, from).map((x) => x.replace(/^auth .*/, "auth")).sort()).toEqual([...auths, "join room:1"]); // (a renewal may follow it)
      expect(ch.publish("hi")).toBe(true);
    });

    it("another org's token from the same source: what is on its way for the one before is not taken", async () => {
      const s = server({ verify: () => ({ subject: "ana" }) });
      let token = jwt({ exp: 1 });
      const a = makeClient(s, { auth: () => token, onError: () => {} });
      open.push(a);
      const ch = a.channel<string>("room:1");
      const got: string[] = [];
      ch.subscribe((m) => got.push(m.data));
      await until(() => ch.status() === "joined");
      const ws = s.history[0]!;
      ws.hold();
      token = jwt({ exp: 4e9, org: "b" });
      ws.held!.push(JSON.stringify({ t: "authExpired" }));
      ws.release();
      ws.hold();
      await until(() => out(ws).length === 2);
      ws.held!.unshift(msg("room:1", "org a's"));
      expect(ch.status()).toBe("connecting");
      ws.release();
      await until(() => ch.status() === "joined");
      expect(out(ws)[2]).toBe("join room:1");
      ws.deliver(msg("room:1", "org b's"));
      await until(() => got.length > 0);
      expect(got).toEqual(["org b's"]);
    });

    describe("other claims of the same user that the shard refuses (#807)", () => {
      /** The shard knows the claims of `takes`; Ana is in `room:1` with those of org "a", and Zoe hears what is said there. */
      async function inOrg(takes: Set<string>, revoked = false) {
        const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; org: string };
        const s = server({
          verify: (t) => (takes.has(claims(t).org) ? { subject: claims(t).sub, claims: { org: claims(t).org } } : null),
          revoked: (t) => revoked && !takes.has(claims(t).org),
          ephemeral: { authorize: () => true },
        });
        const errors: string[] = [];
        const a = makeClient(s, { auth: () => jwt({ org: "a" }), onError: (e) => void errors.push(e.code) });
        const z = makeClient(s, { auth: () => jwt({ sub: "zoe", org: "a" }) });
        open.push(a, z);
        const ch = a.channel<string>("room:1");
        const others = z.channel<string>("room:1");
        const heard: string[] = [];
        others.subscribe((m) => heard.push(m.data));
        await until(() => ch.status() === "joined" && others.members().length === 2);
        const ws = s.history.find((x) => x.identity?.subject === "ana")!;
        return { s, a, ch, others, heard, errors, ws, from: ws.sent.length };
      }
      const sub = (n: string) => jwt({ org: n });

      it("no channel is in under the claims before; it joins once the shard takes a token of the current ones", async () => {
        const takes = new Set(["a"]);
        const { a, ch, others, heard, errors, ws, from } = await inOrg(takes);
        a.setAuth(() => sub("b"));
        await until(() => ch.status() === "refused");
        expect([ch.error()?.code, errors, ch.members(), ch.self()]).toEqual(["unauthenticated", ["unauthenticated"], [], null]);
        expect(ch.publish("as org a?")).toBe(false);
        // Nor is one opened now, nor by a state; the others see that Ana is out.
        const late = a.channel("room:2", { state: { n: 1 } });
        ch.setState({ n: 2 });
        expect([late.status(), late.error()?.code]).toEqual(["refused", "unauthenticated"]);
        await until(() => others.members().length === 1);
        expect(out(ws, from).filter((x) => !x.startsWith("auth"))).toEqual(["leave room:1"]);
        takes.add("b");
        a.setAuth(() => jwt({ org: "b", iat: 2 }));
        await until(() => ch.status() === "joined" && late.status() === "joined" && others.members().length === 2);
        expect(ch.error()).toBe(null);
        expect(ch.publish("as org b")).toBe(true);
        await until(() => heard.length > 0);
        expect(heard).toEqual(["as org b"]);
      });

      it("back to the claims that the shard took: in again", async () => {
        const { a, ch } = await inOrg(new Set(["a"]));
        a.setAuth(() => sub("b"));
        await until(() => ch.status() === "refused");
        a.setAuth(() => sub("a"));
        await until(() => ch.status() === "joined");
      });

      it("a channel opened after the refusal, or before the answer, with none open before, is told or waits too", async () => {
        const { a, ch, ws } = await inOrg(new Set(["a", "c"]));
        ch.leave();
        a.setAuth(() => sub("b"));
        await until(() => out(ws).at(-1)?.startsWith("auth"));
        await tick(); // (the refusal has come: the fake server answers in microtasks)
        const late = a.channel("room:2");
        expect([late.status(), late.error()?.code]).toEqual(["refused", "unauthenticated"]);
        late.leave();
        ws.hold();
        a.setAuth(() => sub("c"));
        await until(() => ws.sent.some((m) => typeof m === "object" && m.t === "auth" && m.token === sub("c")));
        const early = a.channel("room:3");
        expect(early.status()).toBe("connecting");
        expect(out(ws)).not.toContain("join room:3");
        ws.release();
        await until(() => early.status() === "joined");
      });

      it("the first channel, opened after the token went out: it asks whether the shard took it, once, and joins", async () => {
        const { a, ch, ws, from } = await inOrg(new Set(["a", "b"]));
        ch.leave();
        a.setAuth(() => sub("b"));
        await until(() => out(ws).at(-1)?.startsWith("auth"));
        const late = a.channel("room:2");
        late.setState({ n: 1 });
        expect(late.status()).toBe("connecting");
        await until(() => late.status() === "joined");
        expect(ws.sent.slice(from).filter((m) => typeof m === "object" && m.t === "sub")).toHaveLength(1);
      });

      it("a plain renewal refused on the way says nothing of the new claims: in, as the shard took them", async () => {
        const takes = new Set(["a"]);
        const { a, ch, ws, from } = await inOrg(takes);
        const auths = () => out(ws, from).filter((x) => x.startsWith("auth")).length;
        ws.hold();
        takes.delete("a");
        a.setAuth(() => jwt({ org: "a", iat: 1 }));
        await until(() => auths() === 1);
        takes.add("b");
        a.setAuth(() => sub("b"));
        await until(() => auths() === 2);
        const seen: string[] = [];
        ch.onChange(() => seen.push(ch.status()));
        ws.release();
        await until(() => ch.status() === "joined");
        expect(seen).not.toContain("refused");
      });

      it("two in a row: the refusal of the first says nothing of the second, and the other way round", async () => {
        for (const [takes, end, open] of [["c", "joined", true], ["b", "refused", true], ["c", "joined", false], ["b", "refused", false]] as const) {
          const { a, ch: first, ws, from } = await inOrg(new Set(["a", takes]));
          let ch = first;
          if (!open) ch.leave();
          const seen: string[] = [];
          ch.onChange(() => seen.push(ch.status()));
          ws.hold();
          a.setAuth(() => sub("b"));
          const auths = () => out(ws, from).filter((x) => x.startsWith("auth")).length;
          await until(() => auths() === 1);
          a.setAuth(() => sub("c"));
          await until(() => auths() === 2);
          // Nothing is asked before the shard has said which it takes.
          expect(out(ws, from).filter((x) => !x.startsWith("auth"))).toEqual(open ? [] : ["leave room:1"]);
          if (!open) ch = a.channel("room:2");
          ws.release();
          await until(() => ch.status() === end);
          expect(seen.filter((x) => x !== "connecting" && x !== end)).toEqual([]);
        }
      });

      it("back to claims that are on their way: only the answer to the last token counts, not one to the same claims before", async () => {
        for (const last of ["refused", "joined"] as const) {
          const takes = new Set(["a", "b", "c"]);
          const { a, ch, others, heard, ws, from } = await inOrg(takes);
          const seen: string[] = [];
          let said = false;
          ch.onChange(() => {
            seen.push(ch.status());
            if (ch.status() === "joined" && !said) said = ch.publish("as whom?");
          });
          ws.hold();
          for (const [i, org] of ["b", "c", "b"].entries()) {
            // The first "b" and "c" are taken either way: it is the last token that the shard may not take.
            if (i === 2 && last === "refused") takes.delete("b");
            a.setAuth(() => jwt({ org, iat: i }));
            await until(() => out(ws, from).filter((x) => x.startsWith("auth")).length === i + 1);
          }
          // The answers come one at a time.
          const answers = ws.held!;
          ws.held = null;
          for (const data of answers) {
            ws.onmessage?.({ data });
            await tick();
          }
          await until(() => ch.status() === last);
          expect(seen.filter((x) => x !== "connecting" && x !== last)).toEqual([]);
          if (last === "refused") {
            await until(() => others.members().length === 1);
            expect([ch.publish("as org c?"), heard, out(ws, from).filter((x) => x.startsWith("join"))]).toEqual([false, [], []]);
          }
        }
      });

      it("the refusal of a source replaced since says nothing to its channels: they wait for the next one", async () => {
        // (The last: the very token that the shard refused, as revoked.)
        for (const next of ["c", "d", "b"]) {
          const { a, ch, others, ws, from } = await inOrg(new Set(["a", "c"]), next === "b");
          const seen: string[] = [];
          ws.hold();
          a.setAuth(() => sub("b"));
          await until(() => out(ws, from).some((x) => x.startsWith("auth")));
          let answer!: (t: string) => void;
          a.setAuth(() => new Promise<string>((r) => (answer = r)));
          const late = a.channel("room:2");
          for (const c of [ch, late]) c.onChange(() => seen.push(c.status()));
          expect(ws.held!.some((x) => x.includes("unauthenticated"))).toBe(true);
          ws.release();
          await tick(5);
          expect([ch, late].map((c) => [c.status(), c.error()])).toEqual([["connecting", null], ["connecting", null]]);
          expect(seen).not.toContain("refused");
          answer(sub(next));
          const end = next === "c" ? "joined" : "refused";
          await until(() => ch.status() === end && late.status() === end);
          await until(() => others.members().length === (next === "c" ? 2 : 1));
        }
      });

      it("a listener that replaces the source as it hears of the refusal: it is over for the other channels too", async () => {
        const { a, ch } = await inOrg(new Set(["a", "c"]));
        const late = a.channel("room:2");
        await until(() => late.status() === "joined");
        const seen: unknown[] = [];
        let answer: ((t: string) => void) | undefined;
        for (const c of [ch, late])
          c.onChange(() => {
            seen.push([c.name, c.status(), c.error()?.code]);
            if (c.status() === "refused" && !answer) a.setAuth(() => new Promise<string>((r) => (answer = r)));
          });
        a.setAuth(() => sub("b"));
        await until(() => answer !== undefined);
        await tick(5);
        expect([ch, late].map((c) => [c.status(), c.error(), c.publish("x")])).toEqual([["connecting", null, false], ["connecting", null, false]]);
        // Told of the refusal once: the one that acted on it.
        expect(seen.filter((x) => (x as string[])[1] === "refused")).toHaveLength(1);
        answer!(sub("c"));
        await until(() => ch.status() === "joined" && late.status() === "joined");
      });

      it("the refusal goes as another token is tried, and the listeners hear of it", async () => {
        for (const how of ["another source", "the same source", "another socket"]) {
          const takes = new Set(["a", "c"]);
          const { s, a, ch, ws } = await inOrg(takes);
          let token = sub("b");
          a.setAuth(() => token);
          await until(() => ch.status() === "refused");
          const late = a.channel("room:2");
          const seen: unknown[] = [];
          for (const c of [ch, late]) c.onChange(() => seen.push([c.name, c.status(), c.error()?.code]));
          ws.hold();
          token = sub("c");
          if (how === "another source") a.setAuth(() => token);
          else if (how === "another socket") ws.drop();
          else void (a as unknown as { reauthAll(): Promise<void> }).reauthAll();
          if (how === "another source") expect([ch.status(), late.status()]).toEqual(["connecting", "connecting"]);
          await until(() => seen.length >= 2);
          expect(seen.slice(0, 2)).toEqual([["room:1", "connecting", undefined], ["room:2", "connecting", undefined]]);
          if (how !== "another socket") {
            await until(() => ws.sent.some((m) => typeof m === "object" && m.t === "auth" && m.token === token));
            await tick(5);
            expect([ch, late].map((c) => [c.status(), c.error(), c.publish("x" as never)])).toEqual([["connecting", null, false], ["connecting", null, false]]);
            ws.release();
          }
          await until(() => ch.status() === "joined" && late.status() === "joined");
          expect(seen.some((x) => (x as string[])[1] === "refused")).toBe(false);
          expect(s.open().length).toBeGreaterThan(0);
        }
      });

      it("a socket with no channel asks nothing of the shard about it", async () => {
        const { a, ch, ws, from } = await inOrg(new Set(["a", "b"]));
        ch.leave();
        a.subscribe(unsafeRef<"query">("messages:list"), { channel: "x" }, {}, () => {});
        const auths = () => out(ws, from).filter((x) => x.startsWith("auth")).length;
        for (const [i, org] of ["b", "b", "b", "a", "a"].entries()) {
          a.setAuth(() => jwt({ org, iat: i }));
          await until(() => auths() === i + 1);
          await tick();
        }
        expect(ws.sent.slice(from).filter((m) => typeof m === "object" && m.t === "sub" && m.fn === "$auth")).toEqual([]);
      });

      // Three tokens in a row, of any org, each taken or not (an odd `iat`), the channel opened at any moment, and the
      // answers held back or not: each of the 2160 ways, many side by side.
      it("whatever the shard took and whenever a channel is opened: in on the current claims, or refused", { timeout: 60_000 }, async () => {
        const kinds = ["a", "b", "c"].flatMap((org) => [{ org, ok: true }, { org, ok: false }]);
        const wrong: string[] = [];
        const way = async (n: number) => {
          const tokens = [n % 6, Math.floor(n / 6) % 6, Math.floor(n / 36) % 6].map((i) => kinds[i]!);
          const opens = Math.floor(n / 216) % 5;
          const held = n >= 1080;
          const s = server({
            ephemeral: { authorize: () => true },
            verify: (t) => {
              const c = JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { org: string; iat: number };
              return c.iat % 2 ? null : { subject: "ana", claims: { org: c.org } };
            },
          });
          const a = makeClient(s, { auth: () => jwt({ org: "a", iat: 0 }), onError: () => {} });
          a.subscribe(unsafeRef<"query">("messages:list"), { channel: "x" }, {}, () => {});
          let ch: ReturnType<typeof a.channel> | undefined;
          const seen: string[] = [];
          const runs = () => (s.open()[0]!.identity as { claims?: { org?: string } } | null)?.claims?.org;
          const start = () => {
            ch = a.channel("room:1");
            ch.onChange(() => void (ch!.status() === "joined" && !held && ch!.publish("x") && runs() !== now && seen.push(`in as ${runs()}, not ${now}`)));
          };
          let now = "a";
          const ws = () => s.open()[0]!;
          await until(() => ws()?.identity);
          if (opens === 0) start();
          await tick();
          if (held) ws().hold();
          for (const [i, { org, ok }] of tokens.entries()) {
            now = org;
            a.setAuth(() => jwt({ org, iat: 2 * (i + 1) + (ok ? 0 : 1) }));
            await until(() => out(ws()).filter((x) => x.startsWith("auth")).length >= i + 1);
            if (opens === i + 1) start();
            if (!held) await tick();
          }
          if (held) ws().release();
          await tick();
          if (opens === 4) start();
          for (let i = 0; i < 6; i++) await tick();
          const end = runs() === now ? "joined" : "refused";
          // (Refused last, with other tokens gone out before there was a channel: it may not know that the shard runs the
          // same claims by one of those. Contracts.)
          const unsure = !tokens[2]!.ok && opens > 0 && ch!.status() === "refused";
          if ((ch!.status() !== end && !unsure) || seen.length) wrong.push(`${tokens.map((t) => `${t.org}${t.ok ? "" : " refused"}`).join(", ")}; opened at ${opens}${held ? ", held" : ""}: ${ch!.status()}, the shard runs ${runs()} ${seen.join()}`);
          a.close();
        };
        for (let n = 0; n < 2160; n += 120) await Promise.all(Array.from({ length: 120 }, (_, i) => way(n + i)));
        expect(wrong).toEqual([]);
      });
    });

    it("a socket that opens meanwhile, as nobody, joins nothing until then", async () => {
      const { s, a, ch } = await joined("user:ana", "room:1");
      const openSockets = holdOpening(s);
      s.history[0]!.drop();
      await until(() => s.history.length === 2);
      // This attempt has its token, from the source before; the socket opens as the new one is asked.
      await tick(5);
      const answer = pending(a);
      openSockets();
      const next = s.history[1]!;
      const hellos = () => next.sent.filter((m) => typeof m === "object" && m.t === "hello");
      await until(() => hellos().length === 1);
      expect(hellos()[0]).not.toHaveProperty("token");
      await until(() => next.received.some((m) => typeof m === "object" && m.t === "ready"));
      await tick(5);
      expect([out(next), ch.status(), ch.publish("whose?")]).toEqual([[], "connecting", false]);
      answer("user:bia");
      await until(() => ch.status() === "joined");
      expect(ch.members().map((m) => m.user)).toEqual(["bia"]);
      expect([out(next), s.history.length]).toEqual([["auth user:bia", "join room:1"], 2]);
    });

    it("a socket that starts to open once it is asked says nothing until then", async () => {
      const { s, a, ch } = await joined("user:ana", "room:1");
      const answer = gate();
      a.setAuth(() => answer.opened.then(() => "user:bia"));
      s.history[0]!.drop();
      await until(() => s.history[1]?.readyState === 1);
      await tick(20);
      expect(s.history.slice(1).flatMap((ws) => out(ws))).toEqual([]);
      answer.open();
      await until(() => ch.status() === "joined");
      expect(ch.members().map((m) => m.user)).toEqual(["bia"]);
      expect(s.history.at(-1)!.sent.filter((m) => typeof m === "object" && m.t === "join")).toHaveLength(1);
    });

    it("a join whose answer comes meanwhile is asked for again, though the token turns out to be the same", async () => {
      const { a, ws } = await joined("user:ana", "room:1");
      ws.hold();
      const late = a.channel("room:2");
      await until(() => out(ws).at(-1) === "join room:2");
      const answer = pending(a);
      ws.release();
      await tick(5);
      expect(late.status()).toBe("connecting");
      answer("user:ana");
      await until(() => late.status() === "joined");
    });

    it("another user's token from the same source between a socket's `hello` and its `ready`: one join, after their `auth`", async () => {
      let token = "user:ana";
      const s = server({
        verify: (t) => {
          if (s.history.length === 1 && t === "user:ana") s.history[0]!.hold(); // (its `ready` waits)
          return { subject: t.slice(5) };
        },
      });
      const a = makeClient(s, { auth: () => token });
      open.push(a);
      const ch = a.channel("room:1");
      await until(() => s.history[0]?.held?.length === 1);
      token = "user:bia";
      const elsewhere = a.channel("room:1", { shard: "org:other" });
      await until(() => elsewhere.status() === "joined");
      s.history[0]!.release();
      await until(() => ch.status() === "joined");
      expect(ch.members().map((m) => m.user)).toEqual(["bia"]);
      expect(out(s.history[0]!)).toEqual(["auth user:bia", "join room:1"]);
    });

    // Side by side: each waits out a backoff of 1 to 6 s, with a server and clients of its own.
    describe("a new source that fails first", { concurrent: true }, () => {
      const failing = (a: EmberClient, times = 1) => {
        const asked = { n: 0 };
        a.setAuth(async () => {
          if (++asked.n <= times) throw new Error("network");
          return "user:bia";
        });
        return asked;
      };

      it("a channel from before is in once it answers", async () => {
        const { a, ch } = await joined("user:ana", "room:1", {});
        const asked = failing(a);
        await until(() => ch.status() === "joined", 4_000);
        expect([asked.n, ch.members().map((m) => m.user)]).toEqual([2, ["bia"]]);
      });

      it("one opened after the failure too, with no channel before it", async () => {
        const s = server();
        const a = client(s, "user:ana");
        const off = a.subscribe(unsafeRef<"query">("messages:list"), { channel: "g" }, {}, () => {});
        await until(() => s.subscriptionCount("org:acme") === 1);
        off();
        const asked = failing(a);
        await until(() => asked.n === 1);
        await tick(20);
        expect(asked.n).toBe(1);
        const ch = a.channel("room:1");
        await until(() => ch.status() === "joined");
        expect([asked.n, ch.members().map((m) => m.user)]).toEqual([2, ["bia"]]);
      });

      it("states set meanwhile do not ask ahead of the backoff; the last one goes", async () => {
        const { a, ch } = await joined("user:ana", "room:1");
        const asked = failing(a, 2);
        await until(() => asked.n === 1);
        for (let i = 0; i <= 20; i++) {
          ch.setState(i);
          await tick(5);
        }
        expect(asked.n).toBe(1);
        await until(() => ch.status() === "joined", 9_000);
        expect([asked.n, ch.members()[0]]).toMatchObject([3, { user: "bia", state: 20 }]);
      }, 12_000);

      it("the page hidden meanwhile: asked when it is back", async () => {
        let emit!: (e: ConnectivityEvent) => void;
        const s = server();
        const a = client(s, "user:ana", { connectivity: { subscribe: (e) => ((emit = e), () => {}) } });
        const ch = a.channel("room:1");
        await until(() => ch.status() === "joined");
        emit("background");
        const asked = failing(a);
        await tick(2_300);
        ch.setState(1);
        await tick(5);
        expect([asked.n, ch.status()]).toEqual([1, "connecting"]);
        emit("foreground");
        await until(() => ch.status() === "joined");
        expect(ch.members()).toMatchObject([{ user: "bia", state: 1 }]);
      });

      it("offline meanwhile: in once online", async () => {
        let emit!: (e: ConnectivityEvent) => void;
        const s = server();
        const a = client(s, "user:ana", { connectivity: { subscribe: (e) => ((emit = e), () => {}) } });
        const ch = a.channel("room:1");
        await until(() => ch.status() === "joined");
        const asked = failing(a);
        await until(() => asked.n === 1);
        emit("offline");
        emit("online");
        await until(() => ch.status() === "joined", 4_000);
        expect(ch.members().map((m) => m.user)).toEqual(["bia"]);
      });
    });

    describe("with no socket open, the list of the user before goes once it is known who is next", () => {
      async function offline(token = "user:ana") {
        let emit!: (e: ConnectivityEvent) => void;
        let now: string | null = token;
        const s = server();
        const a = client(s, null, { auth: () => now, connectivity: { subscribe: (e) => ((emit = e), () => {}) } });
        const ch = a.channel("room:1");
        await until(() => ch.status() === "joined");
        emit("offline");
        await until(() => s.open("org:acme").length === 0);
        expect(ch.members()).toHaveLength(1);
        const seen: string[] = [];
        ch.onChange(() => seen.push(`${ch.status()} ${ch.members().map((m) => m.user).join()}`));
        return { a, ch, seen, back: () => emit("online"), become: (t: string | null) => void (now = t) };
      }

      it.each([
        ["another user's token", "user:bia", []],
        ["nobody", null, []],
        ["the same user's", "user:ana", ["ana"]],
      ])("`setAuth` with %s", async (_, token, left) => {
        const { a, ch, seen, back } = await offline();
        a.setAuth(() => token);
        await tick(5);
        expect(ch.members().map((m) => m.user)).toEqual(left);
        expect(seen).toEqual(left.length ? [] : ["connecting "]);
        back();
        await until(() => ch.status() === "joined");
        expect(ch.members().map((m) => m.user)).toEqual([token ? token.slice(5) : null]);
      });

      it("signed out: at once", async () => {
        const { a, ch, seen } = await offline();
        a.setAuth(undefined);
        expect([ch.members(), seen]).toEqual([[], ["connecting "]]);
      });

      it("the same source renews a token that does not say whose it is: the list stays, as on an open socket", async () => {
        const { ch, seen, back, become } = await offline("user:ana");
        become("user:ana:4000000000");
        back();
        await until(() => ch.status() === "joined");
        expect(seen).toEqual(["connecting ana", "joined ana"]);
      });

      it("the same source answers for someone else on the way back", async () => {
        const jwt = (sub: string, n: number) => `x.${btoa(JSON.stringify({ sub, n }))}.y`;
        const s = server({ verify: (t) => ({ subject: (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub }) });
        let token = jwt("ana", 1);
        const a = client(s, null, { auth: () => token });
        const ch = a.channel("room:1");
        await until(() => ch.status() === "joined");
        const seen: string[] = [];
        ch.onChange(() => seen.push(`${ch.status()} ${ch.members().map((m) => m.user).join()}`));
        token = jwt("bia", 1);
        s.history[0]!.drop();
        await until(() => seen.at(-1)?.startsWith("joined"));
        // (Until the source has answered nobody can tell; then never ana's.)
        expect(seen).toEqual(["connecting ana", "connecting ", "connecting ", "joined bia"]);
      });
    });

    describe("a listener that leaves other channels as it is told", () => {
      const two = async (then: (a: EmberClient, second: ReturnType<EmberClient["channel"]>) => void) => {
        const { s, a, ch, ws, from } = await joined("user:ana", "room:1");
        const second = a.channel("room:2");
        await until(() => second.status() === "joined");
        let done = false;
        const arm = (when: () => boolean) =>
          ch.onChange(() => {
            if (done || !when()) return;
            done = true;
            then(a, second);
          });
        return { s, a, ch, ws, from: from + 1, arm };
      };
      const rooms = (s: { open(shard: string): FakeSocket[] }) => s.open("org:acme").flatMap((x) => [...x.chans.keys()]).sort();

      it("another user signs in: the one left is not joined again", async () => {
        const { s, a, ch, ws, from, arm } = await two((_, second) => second.leave());
        arm(() => !ch.members().length);
        a.signIn("user:bia");
        await until(() => ch.status() === "joined");
        await tick(5);
        expect(out(ws, from)).toEqual(["auth null", "auth user:bia", "join room:1", "leave room:2"]);
        expect(rooms(s)).toEqual(["room:1"]);
      });

      it("another socket: the same", async () => {
        const { s, ch, ws, arm } = await two((_, second) => second.leave());
        arm(() => s.history.length === 2 && ch.status() === "connecting");
        ws.drop();
        await until(() => s.history.length === 2 && ch.status() === "joined");
        await tick(5);
        expect(out(s.history[1]!)).toEqual(["join room:1", "leave room:2"]);
        expect(rooms(s)).toEqual(["room:1"]);
      });

      it.each(["sign-in", "socket"])("left and opened again (%s): in once, as the new handle", async (how) => {
        let again: ReturnType<EmberClient["channel"]> | undefined;
        const { s, a, ch, ws, from, arm } = await two((c, second) => {
          second.leave();
          again = c.channel("room:2");
        });
        arm(how === "socket" ? () => s.history.length === 2 && ch.status() === "connecting" : () => !ch.members().length);
        if (how === "socket") ws.drop();
        else a.signIn("user:bia");
        await until(() => again?.status() === "joined");
        await tick(5);
        const sentNow = how === "socket" ? out(s.history[1]!) : out(ws, from);
        expect(sentNow.filter((x) => x.endsWith("room:2"))).toEqual(["leave room:2", "join room:2"]);
        expect([rooms(s), again!.members().length]).toEqual([["room:1", "room:2"], 1]);
      });
    });

    it("data and state that JSON does not carry are refused at the call here too, and the state given before stays (#691)", async () => {
      const { a, ch, ws, from } = await joined("user:ana", "room:1");
      const answer = pending(a);
      const bad = { at: new Date(0) };
      const refused = expect.objectContaining({ code: "bad_args" });
      expect(() => ch.publish(bad as never)).toThrow(refused);
      ch.setState({ n: 1 });
      expect(() => ch.setState(bad)).toThrow(refused);
      expect(() => a.channel("room:2", { state: bad })).toThrow(refused);
      answer("user:bia");
      await until(() => ch.status() === "joined");
      await tick(5);
      expect(ch.members()).toMatchObject([{ user: "bia", state: { n: 1 } }]);
      expect(out(ws, from)).toEqual(["auth null", "auth user:bia", "join room:1"]);
    });

    it("a refused channel asked for again and left before the answer: the shard does not keep it", async () => {
      let open = false;
      const s = server({ ephemeral: { authorize: () => open } });
      const a = client(s, "user:ana");
      const ch = a.channel("room:1");
      await until(() => ch.status() === "refused");
      const ws = s.open("org:acme")[0]!;
      open = true;
      ws.hold();
      a.signIn("user:ana");
      await until(() => sent(s, "join").length === 2);
      expect(ch.status()).toBe("refused");
      ch.leave();
      await tick(5);
      expect([...ws.chans.keys()]).toEqual([]);
    });

    it("a channel opened as the socket goes: one next socket, and what is asked on it while its token is renewed is answered", async () => {
      let n = 0;
      const auth = async (o?: { fresh?: boolean }) => {
        if (o?.fresh) await tick(80); // longer than the backoff
        return o?.fresh || !n ? `user:ana:${++n}` : `user:ana:${n}`;
      };
      const s = server({ verify: (t) => ({ subject: t.split(":")[1]!, exp: 4_000_000_000 }) });
      const a = client(s, null, { auth, backoff: { initialMs: 60 }, random: () => 0 });
      const ch = a.channel("room:1");
      await until(() => ch.status() === "joined");
      let second: ReturnType<EmberClient["channel"]> | undefined;
      ch.onChange(() => void (ch.status() === "connecting" && (second ??= a.channel("room:2"))));
      s.open("org:acme")[0]!.drop();
      await until(() => second?.status() === "joined");
      s.revokeSockets();
      await tick();
      const me = unsafeRef<"query">("users:me");
      a.subscribe(me, {}, {}, () => {});
      await until(() => a.localQueryResult(me, {})?.value === "ana", 500);
      expect(s.history).toHaveLength(2);
    });

    it.each(["signs in", "signs out"])("someone %s: no channel of any shard gives the list before, or takes a message, once one is told", async (how) => {
      const s = server();
      const a = client(s, "user:ana");
      const all = ["org:acme", "org:other"].map((shard) => a.channel("room:1", { shard }));
      await until(() => all.every((c) => c.status() === "joined"));
      const wrong: unknown[] = [];
      let told = 0;
      for (const c of all)
        c.onChange(() => {
          // (Until the source answers, the lists may be the same user's.)
          if (how === "signs in" && all.every((x) => x.members().length)) return;
          told++;
          for (const x of all) if (x.members().some((m) => m.user === "ana") || (x.status() === "joined" && x.members().length === 0)) wrong.push([x.shard, x.status(), x.members()]);
        });
      if (how === "signs in") a.signIn("user:bia");
      else a.setAuth(undefined);
      await until(() => all.every((c) => c.status() === "joined"));
      expect(told).toBeGreaterThanOrEqual(2);
      expect(wrong).toEqual([]);
      expect(all.map((c) => c.members()[0]?.user)).toEqual(how === "signs in" ? ["bia", "bia"] : [null, null]);
    });

    it("a channel opened by who is told that another one waits joins once", async () => {
      const { a, ch, ws, from } = await joined("user:ana", "room:1");
      let late: ReturnType<EmberClient["channel"]> | undefined;
      ch.onChange(() => {
        // (Emptied: the `auth` is out, and the channels join again one after the other.)
        if (!ch.members().length) late ??= a.channel("room:2");
      });
      a.signIn("user:bia");
      await until(() => late?.status() === "joined");
      expect(out(ws, from).filter((x) => x === "join room:2")).toHaveLength(1);
    });

    it("on the next socket an answer without a `ref` counts again", async () => {
      const hello = (t: string) => {
        if (s.history.length === 2 && !s.history[1]!.held) s.history[1]!.hold(); // (nothing gets out before the test looks)
        return { subject: t.slice(5) };
      };
      const { s, a, ch, ws } = await joined("user:ana", "room:1", { verify: (t) => (t === "user:bia" ? hello(t) : { subject: t.slice(5) }) });
      a.signIn("user:bia");
      await until(() => ch.members()[0]?.user === "bia");
      ws.drop();
      await until(() => s.history[1]?.held?.some((x) => x.includes('"ready"')) === true);
      const next = s.history[1]!;
      // Its `ready` first: the channel asks to be in, and the answer to that is what is replaced.
      const ready = next.held!.splice(0, next.held!.length);
      next.release();
      for (const x of ready) next.deliver(x);
      next.hold();
      await until(() => next.held!.some((x) => x.includes('"joined"')));
      next.held!.splice(0, next.held!.length, ...next.held!.filter((x) => !x.includes('"joined"')), JSON.stringify({ t: "left", ch: "room:1", code: "channel_denied", message: "no" }));
      next.release();
      await until(() => ch.status() !== "connecting");
      expect([ch.status(), ch.error()?.code]).toEqual(["refused", "channel_denied"]);
    });

    it("left meanwhile: the user before is out at once", async () => {
      const { a, ch, ws, from } = await joined("user:ana", "room:1");
      pending(a);
      ch.leave();
      await until(() => out(ws, from).length > 0);
      expect(out(ws, from)).toEqual(["leave room:1"]);
      const again = a.channel("room:1");
      await tick(5);
      expect([again.status(), out(ws, from)]).toEqual(["connecting", ["leave room:1"]]);
    });
  });

  it("the fake server's own decoder takes ref on join and pub (a non-negative integer, as the runtime's)", async () => {
    const s = new FakeEmberServer({ ephemeral: true });
    const a = client(s, null);
    const ch = a.channel("room:ref");
    await until(() => ch.status() === "joined");
    const ws = s.history[0]!;
    ws.send(JSON.stringify({ t: "pub", ch: "room:ref", data: 1, ref: 7 }));
    await until(() => ws.received.some((m) => m !== "pong" && m.t === "published" && m.ref === 7));
    ws.send(JSON.stringify({ t: "join", ch: "room:ref", ref: -1 }));
    await until(() => ws.received.some((m) => m !== "pong" && m.t === "err" && m.code === "bad_frame" && m.message.includes("ref")));
  });

  it("an older runtime: unsupported, nothing sent; a stray joined does not make it joined", async () => {
    const s = messagesServer();
    const a = client(s, "user:ana");
    const ch = a.channel("room:1");
    await until(() => ch.status() === "unsupported");
    expect(ch.error()?.code).toBe("unsupported");
    expect(ch.publish("x")).toBe(false);
    expect(sent(s, "join")).toHaveLength(0);
    s.history.at(-1)!.deliver(JSON.stringify({ t: "joined", ch: "room:1", self: "m9", members: [{ id: "m9", user: "ana" }] }));
    await tick(5);
    expect(ch.status()).toBe("unsupported");
    expect(ch.members()).toEqual([]);
    expect(ch.self()).toBeNull();
  });

  it("a join refused under the identity before an auth that went out meanwhile is tried again under the new one", async () => {
    const s = server();
    const a = client(s, null);
    const lobby = a.channel("room:0");
    await until(() => lobby.status() === "joined");
    const ws = s.history.at(-1)!;
    // The shard's answers wait: the join goes out anonymous, the sign-in's auth right behind it.
    ws.hold();
    const vip = a.channel("vip");
    await until(() => ws.sent.some((m) => typeof m === "object" && m.t === "join" && m.ch === "vip"));
    a.signIn("user:ana");
    await until(() => ws.sent.some((m) => typeof m === "object" && m.t === "auth"));
    ws.release();
    await until(() => vip.status() === "joined");
    expect(vip.members().map((m) => m.user)).toEqual(["ana"]);
    expect(ws.sent.filter((m) => typeof m === "object" && m.t === "join" && m.ch === "vip")).toHaveLength(2);
  });

  it("rate_limited: joins again a second later", async () => {
    const s = server();
    const a = client(s, "user:ana");
    const ch = a.channel("room:rl");
    await until(() => ch.status() === "joined");
    const ws = s.history.at(-1)!;
    ws.deliver(JSON.stringify({ t: "left", ch: "room:rl", code: "rate_limited", message: "slow down" }));
    await until(() => ch.status() === "refused");
    expect(ch.error()?.code).toBe("rate_limited");
    await until(() => ch.status() === "joined", 3_000);
    expect(ws.sent.filter((m) => typeof m === "object" && m.t === "join")).toHaveLength(2);
  });

  it("an err about a channel this client does not have is not reported as an error", async () => {
    const s = server();
    const errors: unknown[] = [];
    const a = client(s, "user:ana", { onError: (e) => errors.push(e) });
    const ch = a.channel("room:e");
    await until(() => ch.status() === "joined");
    s.history.at(-1)!.deliver(JSON.stringify({ t: "err", code: "not_joined", message: "x", ch: "room:gone" }));
    s.history.at(-1)!.deliver(JSON.stringify({ t: "msg", ch: "room:gone", from: "m9", user: null, data: 1 }));
    await tick(5);
    expect(errors).toEqual([]);
  });

  it("a socket that only listens to a busy channel still pings every interval", async () => {
    const s = server();
    const listener = client(s, "user:ana", { heartbeat: { intervalMs: 30, timeoutMs: 1_000 } });
    const talker = client(s, "user:bia");
    const l = listener.channel("room:busy");
    const t = talker.channel("room:busy");
    await until(() => l.status() === "joined" && t.status() === "joined");
    const ws = s.history.find((x) => x.identity?.subject === "ana")!;
    const timer = setInterval(() => t.publish("tick"), 5);
    try {
      await until(() => ws.sent.filter((m) => m === "ping").length >= 2, 2_000);
    } finally {
      clearInterval(timer);
    }
  });

  it("a socket in a channel that also publishes does not ping: what it sends keeps it alive", async () => {
    const s = server();
    const hb = { heartbeat: { intervalMs: 120, timeoutMs: 2_000 } };
    const a = client(s, "user:ana", hb);
    const b = client(s, "user:bia", hb);
    const ca = a.channel("room:chat");
    const cb = b.channel("room:chat");
    await until(() => ca.status() === "joined" && cb.status() === "joined");
    const pingsBefore = s.history.flatMap((ws) => ws.sent).filter((m) => m === "ping").length;
    ca.publish("a");
    cb.publish("b");
    const timer = setInterval(() => {
      ca.publish("a");
      cb.publish("b");
    }, 10);
    try {
      await tick(360);
    } finally {
      clearInterval(timer);
    }
    expect(s.history.flatMap((ws) => ws.sent).filter((m) => m === "ping").length).toBe(pingsBefore);
  });

  // Simulated time (#274, as multitab.test.ts since #266; test/sim-time.ts). A follower's `cid?` handshake is two
  // BroadcastChannel hops (0 ms timers of the fake tabs) racing the hub's `clientIdTimeoutMs` timer: on wall-clock time
  // a busy machine let the timer win, the follower made its own clientId and the leader gave it a socket of its own.
  // Here `until` runs the simulation in order and each fixed window is `elapse(ms)` of simulated time.
  describe("on simulated time", () => {
    const until = untilSimulated;
    beforeEach(useSimulatedTime);
    // Inner hooks run before the file-level `afterEach`: the clients are closed here, still on simulated time, so the
    // hubs' close timers run on the clock they were set on; the file-level cleanup then finds `open` empty.
    afterEach(() => {
      for (const c of open.splice(0)) c.close();
      useRealTime();
    });

    /** A client in FakeBrowser tab `t` (option `multiTab` as an options object: its hub module is loaded with `import()`). */
    function tabClient(s: ReturnType<typeof server>, token: string | null, t: FakeTab, tabs: Partial<MultiTabOptions>, opts: Parameters<typeof makeClient>[1] = {}) {
      const hub = hubLoadTracker(t.BroadcastChannel);
      const c = client(s, token, { ...opts, multiTab: { locks: t.locks, BroadcastChannel: hub.BroadcastChannel, lifecycle: false, ...tabs } });
      hub.track(c);
      return c;
    }

    it("multiTab: the leader's shared socket that also publishes does not ping", async () => {
      const s = server();
      const browser = new FakeBrowser();
      const t = browser.tab();
      const hb = { heartbeat: { intervalMs: 120, timeoutMs: 2_000 } };
      const a = tabClient(s, "user:ana", t, { clientIdTimeoutMs: 100 }, hb);
      await until(() => a.tabRole === "leader");
      const b = client(s, "user:bia", hb);
      const ca = a.channel("room:chat");
      const cb = b.channel("room:chat");
      await until(() => ca.status() === "joined" && cb.status() === "joined");
      const pingsBefore = s.history.flatMap((ws) => ws.sent).filter((m) => m === "ping").length;
      ca.publish("a");
      cb.publish("b");
      const timer = setInterval(() => {
        ca.publish("a");
        cb.publish("b");
      }, 10);
      try {
        await elapse(360);
      } finally {
        clearInterval(timer);
      }
      expect(s.history.flatMap((ws) => ws.sent).filter((m) => m === "ping").length).toBe(pingsBefore);
    });

    it("multiTab: the leader's shared socket pings every interval while its tabs are in a channel", async () => {
      const s = server();
      const browser = new FakeBrowser();
      const t = browser.tab();
      const a = tabClient(s, "user:ana", t, { clientIdTimeoutMs: 100 }, { heartbeat: { intervalMs: 30, timeoutMs: 1_000 } });
      await until(() => a.tabRole === "leader");
      const talker = client(s, "user:bia");
      const l = a.channel("room:busy");
      const tc = talker.channel("room:busy");
      await until(() => l.status() === "joined" && tc.status() === "joined");
      const ws = s.history.find((x) => x.identity?.subject === "ana")!;
      const timer = setInterval(() => tc.publish("tick"), 5);
      try {
        await until(() => ws.sent.filter((m) => m === "ping").length >= 2, 2_000);
      } finally {
        clearInterval(timer);
      }
    });

    it("multiTab: a tab's state update the shard refused is not sent again on the next shared socket", async () => {
      const s = server({
        ephemeral: {
          authorize: () => true,
          state: (st) => (typeof (st as { color?: unknown } | undefined)?.color === "string" ? undefined : "invalid_state"),
        },
      });
      const t = new FakeBrowser().tab();
      const a = tabClient(s, "user:ana", t, { clientIdTimeoutMs: 100 });
      await until(() => a.tabRole === "leader");
      const ch = a.channel<unknown, { color: unknown }>("room:mts", { state: { color: "red" } });
      await until(() => ch.status() === "joined");
      ch.setState({ color: 42 });
      await until(() => ch.error()?.code === "invalid_state");
      const n = s.history.length;
      s.history.at(-1)!.drop();
      await until(() => s.history.length > n && ch.status() === "joined");
      const joins = s.history.at(-1)!.sent.filter((m) => typeof m === "object" && m.t === "join").map((m) => (m as { state?: unknown }).state);
      expect(joins).toEqual([{ color: "red" }]);
    });

    it("multiTab: one join for the tabs of an identity; messages between them come from the leader; the last tab out leaves", async () => {
      const s = server();
      const browser = new FakeBrowser();
      const tab = (token: string) => tabClient(s, token, browser.tab(), { openTimeoutMs: 2_000, clientIdTimeoutMs: 100 });
      const a = tab("user:ana");
      await until(() => a.tabRole === "leader");
      const b = tab("user:ana");
      const c = tab("user:bia");
      const [ca, cb, cc] = [a, b, c].map((x) => x.channel<string>("room:mt"));
      const inbox = [ca!, cb!, cc!].map((ch) => {
        const got: string[] = [];
        ch.subscribe((m) => got.push(m.data));
        return got;
      });
      await until(() => [ca!, cb!, cc!].every((ch) => ch.status() === "joined"));
      expect(s.history.filter((x) => x.readyState === 1)).toHaveLength(2);
      expect(sent(s, "join")).toHaveLength(2); // one per real socket
      await until(() => cc!.members().length === 2);
      expect(ca!.self()).toBe(cb!.self());

      cb!.publish("from b");
      await until(() => inbox[0]!.length === 1 && inbox[2]!.length === 1);
      expect(inbox).toEqual([["from b"], [], ["from b"]]);

      ca!.leave();
      await elapse(10);
      expect(sent(s, "leave")).toHaveLength(0);
      expect(cc!.members()).toHaveLength(2);
      b.close();
      await until(() => cc!.members().length === 1);
      expect(cc!.members()[0]!.user).toBe("bia");
    });

    it("multiTab: a tab whose new token source has not answered neither publishes nor hears as the user of the others", async () => {
      const s = server();
      const browser = new FakeBrowser();
      const tab = () => tabClient(s, "user:ana", browser.tab(), { openTimeoutMs: 2_000, clientIdTimeoutMs: 100 });
      const a = tab();
      await until(() => a.tabRole === "leader");
      const b = tab();
      const [ca, cb] = [a, b].map((x) => x.channel<string>("room:mt"));
      const heard: string[] = [];
      ca!.subscribe((m) => heard.push(`${m.user}: ${m.data}`));
      await until(() => ca!.status() === "joined" && cb!.status() === "joined");
      let answer!: (t: string) => void;
      const token = new Promise<string>((r) => (answer = r));
      b.setAuth(() => token);
      const again = b.channel<string>("room:mt");
      const got: string[] = [];
      for (const ch of [cb!, again]) ch.subscribe((m) => got.push(m.data));
      expect([cb!.publish("whose?"), again.members()]).toEqual([false, []]);
      ca!.publish("for ana's tabs");
      await elapse(20);
      expect([heard, got, sent(s, "join").length]).toEqual([[], [], 1]);
      answer("user:bia");
      await until(() => again.status() === "joined" && ca!.members().length === 2);
      expect(again.members().find((m) => m.self)?.user).toBe("bia");
      expect(cb!.publish("hi")).toBe(true);
      await until(() => heard.length === 1);
      expect([heard, got]).toEqual([["bia: hi"], []]);
    });

    describe("a handle's last word (#808)", () => {
      /** As `Presence` gives it (its `last-word.ts`). */
      const lastWord = (ch: object, data: string) => (ch as { [k: symbol]: (ch: object) => (data: string) => void })[Symbol.for("ember.channel.lastWord")]!(ch)(data);
      /** Tabs of ana's, the first one the leader, and bia elsewhere; all in `room:lw`, bia writing down what she hears. */
      async function room(opts: Parameters<typeof server>[0] = {}, tabOf: (t: FakeTab) => FakeTab = (t) => t) {
        const s = server(opts);
        const browser = new FakeBrowser();
        const join = async () => {
          const t = browser.tab();
          let net!: (e: ConnectivityEvent) => void;
          const c = tabClient(s, "user:ana", tabOf(t), { openTimeoutMs: 2_000, clientIdTimeoutMs: 100 }, { connectivity: { subscribe: (e) => ((net = e), () => {}) } });
          await until(() => c.tabRole === "leader" || c.tabRole === "follower");
          const ch = c.channel<string>("room:lw");
          const got: string[] = [];
          ch.subscribe((m) => got.push(m.data));
          await until(() => ch.status() === "joined");
          return { t, c, ch, got, net };
        };
        const a = await join();
        const b = await join();
        const bia = client(s, "user:bia").channel<string>("room:lw");
        const heard: string[] = [];
        bia.subscribe((m) => heard.push(m.data));
        await until(() => bia.members().length === 2);
        return { s, browser, a, b, bia, heard, join };
      }
      type Tab = Awaited<ReturnType<typeof room>>["b"];
      const never = () => new Promise<string>(() => {});

      it.each<[string, (b: Tab) => void]>([
        ["leaves", (b) => b.ch.leave()],
        ["closes its client", (b) => b.c.close()],
        ["crashes", (b) => b.t.crash()],
        ["signs out", (b) => b.c.setAuth(undefined)],
        ["signs out, then leaves", (b) => (b.c.setAuth(undefined), b.ch.leave())],
        ["leaves while its new source has not answered", (b) => (b.c.setAuth(never), b.ch.leave())],
      ])("multiTab: said once to the others and to the tabs that stay, when its tab %s", async (_how, go) => {
        const { s, a, b, bia, heard } = await room();
        lastWord(b.ch, "first");
        lastWord(b.ch, "bye");
        await elapse(20);
        expect(heard).toEqual([]);
        const ana = a.ch.self();
        go(b);
        await until(() => heard.length > 0 && a.got.length > 0);
        await elapse(50);
        expect([heard, a.got]).toEqual([["bye"], ["bye"]]);
        expect(bia.members().map((m) => m.id)).toContain(ana);
        // The leader's own business: the shard does not know the frame (the fake keeps one it cannot read as text).
        expect(s.history.flatMap((ws) => ws.sent).filter((m) => JSON.stringify(m).includes("last"))).toEqual([]);
      });

      it("multiTab: the last tab in the channel leaves it and says nothing", async () => {
        const { s, a, b, bia, heard } = await room();
        lastWord(b.ch, "bye");
        a.ch.leave();
        await elapse(20);
        b.t.crash();
        await until(() => bia.members().length === 1);
        expect([heard, sent(s, "pub")]).toEqual([[], []]);
      });

      it("multiTab: given again to the leader of the next socket", async () => {
        const { s, a, b, heard } = await room();
        lastWord(b.ch, "bye");
        await elapse(20);
        const n = s.history.length;
        s.history.find((ws) => ws.identity?.subject === "ana")!.drop();
        await until(() => s.history.length > n && a.ch.status() === "joined" && b.ch.status() === "joined");
        b.t.crash();
        await until(() => heard.length === 1);
        expect(heard).toEqual(["bye"]);
      });

      it("multiTab: one that the shard refused for the rate is said again once it takes a message", async () => {
        let full = true;
        let refused = 0;
        const { a, b, heard } = await room({ ephemeral: { payload: (d) => (d === "bye" && full ? (refused++, "rate_limited") : undefined) } });
        lastWord(b.ch, "bye");
        await elapse(20);
        b.t.crash();
        await until(() => refused > 0);
        expect(heard).toEqual([]);
        full = false;
        a.ch.publish("more");
        await until(() => heard.length === 2);
        expect(heard).toEqual(["more", "bye"]);
      });

      it("multiTab: one that the shard refused is not said again for a handle that is back, but for another one of its tab that is not", async () => {
        // Refused: what the leader says for both handles, and what the tab says for the one that left, once it is back.
        const refused: string[] = [];
        const refuse = new Set(["bye 1", "bye 2"]);
        const { a, b, heard } = await room({ batch: true, ephemeral: { payload: (d) => (refuse.has(d as string) ? (refused.push(d as string), "rate_limited") : undefined) } });
        const other = b.c.channel<string>("room:lw");
        lastWord(b.ch, "bye 1");
        lastWord(other, "bye 2");
        await elapse(20);
        b.net("offline");
        await until(() => refused.length === 2);
        other.leave();
        b.net("online");
        await until(() => b.ch.status() === "joined" && refused.length === 3);
        refuse.clear();
        // (As a `Presence` that is back: in one batch.)
        b.ch.publish("where is everybody?");
        b.ch.publish("here");
        await until(() => heard.includes("bye 2"));
        a.ch.publish("after");
        await until(() => heard.includes("after"));
        await elapse(50);
        expect(refused).toEqual(["bye 1", "bye 2", "bye 2"]);
        expect(heard).toEqual(["where is everybody?", "here", "bye 2", "after"]);
        // Its word is still there for when it goes.
        b.t.crash();
        await until(() => heard.at(-1) === "bye 1");
      });

      it.each([
        ["dropped when someone else signs in", { sub: "eve", org: "a" }, []],
        ["said when the same user is back with other claims, as in another org", { sub: "ana", org: "b" }, ["ana's"]],
      ])("one client: a word that could not be said is %s", async (_, next, said) => {
        const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
        const s = server({ verify: (t) => ({ subject: (JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string }).sub }) });
        const a = client(s, jwt({ sub: "ana", org: "a" }));
        const [h1, h2] = [a.channel<string>("room:lw"), a.channel<string>("room:lw")];
        await until(() => h1.status() === "joined");
        lastWord(h1, "ana's");
        let answer!: (t: string) => void;
        a.setAuth(() => new Promise<string>((r) => (answer = r)));
        h1.leave();
        answer(jwt(next));
        await until(() => h2.status() === "joined");
        await elapse(20);
        expect([h2.members()[0]?.user, sent(s, "pub").map((m) => (m as { data?: unknown }).data)]).toEqual([next.sub, said]);
      });

      it("multiTab: a leader tab with the version before gets no `last`, which it would send to the shard", async () => {
        const posted: string[] = [];
        // What the leader answers to `open` as that version did.
        const older = (t: FakeTab): FakeTab =>
          Object.assign(Object.create(t) as FakeTab, {
            BroadcastChannel: class extends t.BroadcastChannel {
              override postMessage(m: unknown): void {
                const { words: _, ...rest } = m as { words?: true; data?: unknown };
                if (typeof rest.data === "string") posted.push(rest.data);
                super.postMessage(rest);
              }
            },
          });
        const { b, bia, heard } = await room({}, older);
        lastWord(b.ch, "bye");
        await elapse(20);
        expect(posted.filter((d) => d.includes('"last"'))).toEqual([]);
        // Said by the tab itself, when it can.
        b.ch.leave();
        await until(() => heard.length === 1);
        expect([heard, bia.members().length]).toEqual([["bye"], 2]);
      });

      it("one client: said by the handle that leaves; not in then, once the channel is back, if another handle is there", async () => {
        const s = server();
        const a = client(s, "user:ana");
        const [h1, h2, h3] = [a.channel<string>("room:lw"), a.channel<string>("room:lw"), a.channel<string>("room:lw")];
        const bia = client(s, "user:bia").channel<string>("room:lw");
        const heard: string[] = [];
        bia.subscribe((m) => heard.push(m.data));
        await until(() => bia.members().length === 2 && h1.status() === "joined");
        for (const [i, h] of [h1, h2, h3].entries()) lastWord(h, `bye ${i + 1}`);
        h1.leave();
        await until(() => heard.length === 1);
        let answer!: (t: string) => void;
        a.setAuth(() => new Promise<string>((r) => (answer = r)));
        h2.leave();
        await elapse(20);
        expect(heard).toEqual(["bye 1"]);
        answer("user:ana");
        await until(() => h3.status() === "joined");
        await until(() => heard.length === 2);
        expect(heard).toEqual(["bye 1", "bye 2"]);
      });
    });

    it("multiTab: concurrent stateless joins coalesce to one shard join, and a refusal notifies every waiting tab", async () => {
      const s = server({ ephemeral: { authorize: (_id, name) => name === "room:open" } });
      const browser = new FakeBrowser();
      const tab = () => tabClient(s, "user:ana", browser.tab(), { openTimeoutMs: 2_000, clientIdTimeoutMs: 100 });
      const a = tab();
      await until(() => a.tabRole === "leader");
      const b = tab();
      // Establish the shared socket first so we can hold the shard's `left` reply while both tabs join `room:denied`.
      const openA = a.channel<string>("room:open");
      const openB = b.channel<string>("room:open");
      await until(() => openA.status() === "joined" && openB.status() === "joined");
      const shared = s.history.at(-1)!;
      shared.hold();
      let ca!: ReturnType<typeof a.channel<string>>;
      let cb!: ReturnType<typeof b.channel<string>>;
      try {
        const postedBefore = browser.posted;
        ca = a.channel<string>("room:denied");
        cb = b.channel<string>("room:denied");
        // Wait for both tab a's join (sent to shard) and tab b's BroadcastChannel frame to reach the leader before release.
        await until(() => sent(s, "join").some((m) => (m as { ch?: string }).ch === "room:denied") && browser.posted >= postedBefore + 1);
        // The two 0 ms hops that followed (`tick(0)` twice): each is 1 ms on the clamped clock.
        await elapse(2);
      } finally {
        shared.release();
      }
      await until(() => ca.status() === "refused" && cb.status() === "refused");
      expect(ca.error()?.code).toBe("channel_denied");
      expect(cb.error()?.code).toBe("channel_denied");
      expect(sent(s, "join").filter((m) => (m as { ch?: string }).ch === "room:denied")).toHaveLength(1);
      a.close();
      b.close();
    });

    it("multiTab: a stateless join after an intervening stateful join does not coalesce onto an earlier stateless join", async () => {
      const s = server({
        ephemeral: {
          authorize: () => true,
          state: (st) => (typeof (st as { color?: unknown } | undefined)?.color === "string" ? undefined : "invalid_state"),
        },
      });
      const browser = new FakeBrowser();
      const tab = () => tabClient(s, "user:ana", browser.tab(), { openTimeoutMs: 2_000, clientIdTimeoutMs: 100 });
      const a = tab();
      await until(() => a.tabRole === "leader");
      const b = tab();
      const c = tab();
      const [sa, sb, sc] = [a, b, c].map((x) => x.channel<string, { color: string }>("room:seed", { state: { color: "ok" } }));
      await until(() => [sa!, sb!, sc!].every((ch) => ch.status() === "joined"));
      const shared = s.history.at(-1)!;
      shared.hold();
      let ca!: ReturnType<typeof a.channel<string, { color: string }>>;
      let cb!: ReturnType<typeof b.channel<string, { color: string }>>;
      let cc!: ReturnType<typeof c.channel<string, { color: string }>>;
      try {
        // A joins without state, B joins with valid state, C joins without state: C must NOT coalesce onto A.
        ca = a.channel<string, { color: string }>("room:stateful");
        await until(() => sent(s, "join").filter((m) => (m as { ch?: string }).ch === "room:stateful").length === 1);
        cb = b.channel<string, { color: string }>("room:stateful", { state: { color: "red" } });
        await until(() => sent(s, "join").filter((m) => (m as { ch?: string }).ch === "room:stateful").length === 2);
        cc = c.channel<string, { color: string }>("room:stateful");
        await until(() => sent(s, "join").filter((m) => (m as { ch?: string }).ch === "room:stateful").length === 3);
        // Simulate the real runtime refusing A's stateless join (required state) while B and C succeed.
        const refA = (sent(s, "join").find((m) => (m as { ch?: string }).ch === "room:stateful") as { ref?: number }).ref;
        const at = shared.held!.findIndex((f) => f.includes('"t":"joined"') && f.includes('"ch":"room:stateful"') && f.includes(`"ref":${refA}`));
        expect(at).toBeGreaterThanOrEqual(0);
        shared.held![at] = JSON.stringify({ t: "left", ch: "room:stateful", code: "invalid_state", message: "state required", ref: refA });
      } finally {
        shared.release();
      }
      await until(() => ca.status() === "refused" && cb.status() === "joined" && cc.status() === "joined");
      expect(ca.error()?.code).toBe("invalid_state");
      a.close();
      b.close();
      c.close();
    });
  });
});

describe("FakeEmberServer: a socket whose token is over, and channels (as the runtime)", () => {
  const joined = async (server: FakeEmberServer, token: string) => {
    const ws = new server.WebSocket("wss://x.test/ws/org:acme") as unknown as FakeSocket;
    await tick();
    ws.send(JSON.stringify({ t: "hello", protocol: 1, clientId: token, token, features: ["ephemeral"] }));
    ws.send(JSON.stringify({ t: "join", ch: "room:a" }));
    await tick();
    ws.received.length = 0;
    return { ws, says: () => ws.received.splice(0).map((m) => (m === "pong" ? m : m.t === "err" || m.t === "left" ? `${m.t} ${m.code}` : m.t)) };
  };

  it("told `authExpired` once until its next `auth`: at the first message it misses, or the first frame refused", async () => {
    const server = new FakeEmberServer({ ephemeral: true });
    const a = await joined(server, "user:ana");
    const b = await joined(server, "user:bob");
    a.says();
    const pub = (x: typeof a) => x.ws.send(JSON.stringify({ t: "pub", ch: "room:a", data: 1 }));
    server.expireAuth(undefined, false);
    b.ws.send(JSON.stringify({ t: "auth", token: "user:bob" }));
    await tick();
    b.says();
    // (Bob's `auth` was told to the room.)
    expect(a.says()).toEqual(["authExpired"]);
    pub(b);
    pub(a);
    a.ws.send(JSON.stringify({ t: "join", ch: "room:a" }));
    a.ws.send(JSON.stringify({ t: "join", ch: "room:b" }));
    a.ws.send(JSON.stringify({ t: "pub", ch: "room:b", data: 1 }));
    await tick();
    expect(a.says()).toEqual(["err auth_expired", "err auth_expired", "left auth_expired", "err not_joined"]);
    a.ws.send(JSON.stringify({ t: "auth", token: "user:ana" }));
    pub(b);
    await tick();
    expect(a.says()).toEqual(["joined", "msg"]);
    server.expireAuth(undefined, false);
    pub(a);
    pub(a);
    await tick();
    expect(a.says()).toEqual(["authExpired", "err auth_expired", "err auth_expired"]);
  });
});
