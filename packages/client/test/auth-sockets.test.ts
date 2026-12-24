// Who each socket runs as when the token source answers for someone else, or gives a newer token after a refusal: every
// open socket gets it before `watchAuth` says so, nothing of the user before is shown or stored as the next one's, and
// no source, however it answers, makes the client reconnect in a loop.
import { describe, expect, it, vi } from "vitest";
import { EmberClient, MemoryPendingStorage, memorySnapshotCache, unsafeRef, watchAuth, type ConnectivityEvent, type EmberClientOptions, type QueryUpdate, type StorageAdapter } from "../src/index.ts";
import type { FakeServerOptions, FakeSocket } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const me = unsafeRef<"query">("users:me");
const mine = unsafeRef<"query">("users:mine");
const send = unsafeRef<"mutation">("messages:send");
const EXP = 4_000_000_000;
/** `bad`: a token of that user that the server refuses. `org`, `n`: other claims. */
const jwt = (sub: string, more: { exp?: number; bad?: true; org?: string; jti?: number } = {}) => `x.${Buffer.from(JSON.stringify({ sub, exp: EXP, ...more })).toString("base64url")}.y`;
const verify = (t: string) => {
  const p = JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; exp: number; bad?: true };
  return p.bad ? null : { subject: p.sub, exp: p.exp };
};
const server = (o: FakeServerOptions = {}) =>
  messagesServer({
    verify,
    mutations: { "messages:send": (db, { channel, body }, ctx) => db.insert("messages", { channel, body, by: ctx.identity?.subject ?? null }) },
    // A value of its caller's that changes with the data.
    queries: { "users:mine": (db, _args, ctx) => `${ctx.identity?.subject ?? "nobody"} ${db.all("messages").length}` },
    ...o,
  });
const by = (s: ReturnType<typeof server>) => s.rows(SHARD, "messages").map((r) => r.by);
const frames = (s: FakeSocket, t: string) => s.sent.filter((m) => m !== "ping" && m.t === t) as any[];
/** The source is asked again, as another shard's socket or a renewal does. */
const ask = (c: EmberClient) => (c as unknown as { reauthAll(): Promise<void> }).reauthAll();

/** A client over `s` whose source answers `token.now`, one subscription to `users:me`, and all it ever showed. */
function open(s: ReturnType<typeof server>, now: string | null, opts: Partial<EmberClientOptions> = {}) {
  const token = { now };
  const errors: string[] = [];
  const c = makeClient(s, { auth: () => token.now, onError: (e) => errors.push(e.code), ...opts });
  const w = watchAuth(c);
  const shown: unknown[] = [];
  const watch = () => c.subscribe(me, {}, {}, (x) => void shown.push(x.status === "success" ? x.value : x.status));
  return { c, token, errors, w, shown, watch, status: () => w.getSnapshot().status, socket: () => s.open(SHARD)[0]! };
}

describe("a source that answers for someone else, with no setAuth", () => {
  for (const [to, value, status] of [["bob", "bob", "authenticated"], [null, null, "unauthenticated"]] as const) {
    it(`a ready socket runs as ${to ?? "nobody"} before anyone is told`, async () => {
      const s = server();
      const x = open(s, jwt("ana"));
      x.watch();
      await until(() => x.shown.at(-1) === "ana");
      const frame = vi.spyOn(x.socket(), "send");
      const auths: unknown[] = [];
      const off = x.w.subscribe(() => auths.push([x.status(), ...frame.mock.calls.map(([f]) => JSON.parse(f)).flatMap((m) => (m.t === "auth" ? [m.token] : []))]));
      // Caches outside the client ask again as they are told: never as the user before.
      const asked: unknown[] = [];
      x.c.onIdentityChange(() => void x.c.query(me, {}).then((v) => asked.push(v)));
      x.token.now = to && jwt(to);
      // Another shard's socket asks the source.
      x.c.subscribe(me, {}, { shard: "org:other" }, () => {});
      await until(() => x.shown.at(-1) === value);
      expect(x.socket().identity?.subject ?? null).toBe(to);
      expect(x.status()).toBe(status);
      // (`authenticated` before and after: nobody is told.)
      expect(auths).toEqual(to ? [] : [["unauthenticated", null]]);
      await until(() => asked.length);
      expect(asked).toEqual([value]);
      // Never the row of the user before once the client knows.
      expect(x.shown.slice(x.shown.lastIndexOf("ana") + 1)).toEqual(["loading", value]);
      expect(s.history.filter((h) => h.shard === SHARD)).toHaveLength(1);
      off();
      x.c.close();
    });

    it(`an unanswered hello: loading until the socket runs as ${to ?? "nobody"}, on the same socket`, async () => {
      const s = server();
      const x = open(s, jwt("ana"));
      x.watch();
      await until(() => s.history.length === 1);
      const ws = s.history[0]!;
      ws.holdIncoming();
      await until(() => !!ws.heldIncoming?.length);
      x.token.now = to && jwt(to);
      await ask(x.c);
      expect(x.status()).toBe(to ? "loading" : "unauthenticated");
      ws.releaseIncoming();
      await until(() => x.shown.at(-1) === value);
      expect([x.status(), ws.identity?.subject ?? null, s.history.length]).toEqual([status, to, 1]);
      expect(x.shown).not.toContain("ana");
      x.c.close();
    });

    it(`a socket still opening says hello as ${to ?? "nobody"}`, async () => {
      const s = server({ openDelayMs: 20 });
      const x = open(s, jwt("ana"));
      x.watch();
      await until(() => s.history.length === 1);
      await tick(5);
      x.token.now = to && jwt(to);
      await ask(x.c);
      await until(() => x.shown.at(-1) === value);
      expect(frames(s.history[0]!, "hello").map((m) => m.token ?? null)).toEqual([x.token.now]);
      expect([x.status(), s.history.length, x.shown.includes("ana")]).toEqual([status, 1, false]);
      x.c.close();
    });
  }

  it("setAuth while a hello has no answer: another socket, that never says who was before", async () => {
    const s = server();
    const x = open(s, jwt("ana"));
    x.watch();
    await until(() => s.history.length === 1);
    s.history[0]!.holdIncoming();
    await until(() => !!s.history[0]!.heldIncoming?.length);
    x.c.setAuth(() => jwt("bob"));
    await until(() => x.shown.at(-1) === "bob");
    expect([x.status(), x.shown.includes("ana"), s.history.length]).toEqual(["authenticated", false, 2]);
    x.c.close();
  });

  it("ana, then nobody, then bob, while the hello of ana has no answer", async () => {
    const s = server();
    const x = open(s, jwt("ana"));
    x.watch();
    await until(() => s.history.length === 1);
    const ws = s.history[0]!;
    ws.holdIncoming();
    await until(() => !!ws.heldIncoming?.length);
    for (const t of [null, jwt("bob")]) {
      x.token.now = t;
      await ask(x.c);
    }
    ws.releaseIncoming();
    await until(() => x.shown.at(-1) === "bob");
    expect([x.status(), x.shown.includes("ana"), s.history.length]).toEqual(["authenticated", false, 1]);
    x.c.close();
  });

  /** ana's `users:mine` on screen; bob takes over with a newer value of ana's still on its way. */
  async function late(opts: Partial<EmberClientOptions>, batch = false) {
    const s = server({ ident: true, batch });
    const x = open(s, jwt("ana"), opts);
    x.c.subscribe(mine, {}, {}, (v) => void x.shown.push(v.status === "success" ? v.value : v.status));
    await until(() => x.shown.at(-1) === "ana 0");
    const ws = x.socket();
    ws.held = [];
    s.mutateDirect(SHARD, "messages:send", { channel: "a", body: "x" });
    await until(() => ws.held!.some((f) => f.includes("ana 1")));
    x.token.now = jwt("bob");
    await ask(x.c);
    await tick(5);
    ws.release();
    await until(() => x.shown.at(-1) === "bob 1");
    await tick(5);
    expect(x.shown.slice(x.shown.indexOf("ana 0"))).toEqual(["ana 0", "loading", "bob 1"]);
    x.c.close();
  }

  it.each([false, true])("what was on its way for ana is neither shown nor stored as bob's (snapshot cache, batch %s)", async (batch) => {
    const cache = memorySnapshotCache();
    const set = vi.spyOn(cache, "set");
    await late({ snapshotCache: cache }, batch);
    expect(set.mock.calls.map(([id, , e]) => [id.includes("bob"), e.value])).toEqual([[false, "ana 0"], [true, "bob 1"]]);
  });

  it("nor does an offline adapter get it", async () => {
    const updates: QueryUpdate[] = [];
    const storage: StorageAdapter = {
      load: async () => ({ identity: null }),
      persistPending: new MemoryPendingStorage(),
      applyPatch: (u) => void updates.push(u),
      runQueryLocally: async () => undefined,
      setIdentity: () => {},
      sync: [],
      flush: async () => {},
      close: () => {},
    };
    await late({ storage });
    expect(updates.map((u) => [u.identity?.subject, u.value])).toEqual([["ana", "ana 0"], ["bob", "bob 1"]]);
  });

  it("the same user: a renewed token goes to no socket but its own, other claims go to all, and nothing leaves the screen", async () => {
    const s = server();
    const x = open(s, jwt("ana", { jti: 1 }));
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    const shown = x.shown.length;
    x.token.now = jwt("ana", { jti: 2 });
    x.c.subscribe(me, {}, { shard: "org:other" }, () => {});
    await until(() => s.open("org:other")[0]?.subs.size === 1);
    expect(frames(x.socket(), "auth")).toEqual([]);
    x.token.now = jwt("ana", { org: "2" });
    x.c.subscribe(me, {}, { shard: "org:third" }, () => {});
    await until(() => s.open("org:third")[0]?.subs.size === 1);
    expect(frames(x.socket(), "auth").map((m) => m.token)).toEqual([x.token.now]);
    expect(frames(x.socket(), "sub")).toHaveLength(1);
    await tick(5);
    expect(x.shown.slice(shown).filter((v) => v !== "ana")).toEqual([]);
    x.c.close();
  });

  it("a one-shot query on its way over the socket is not asked again as the next user", async () => {
    const s = server();
    const x = open(s, jwt("ana"));
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    x.socket().holdIncoming();
    const q = x.c.query(me, {}, { transport: "socket" }).catch((e: { code: string }) => e.code);
    await tick();
    x.token.now = jwt("bob");
    await ask(x.c);
    s.dropAll();
    expect(await q).toBe("identity_changed");
    x.c.close();
  });

  it.each([true, false])("one that answers someone else every time: as many sockets as shards (pipelined %s)", async (pipelineConnect) => {
    const s = server();
    const answers = [jwt("ana"), null, jwt("bob"), jwt("ana", { bad: true })];
    let n = 0;
    const c = makeClient(s, { auth: () => answers[n++ % answers.length]!, pipelineConnect, onError: () => {} });
    const w = watchAuth(c);
    w.subscribe(() => {});
    for (let i = 0; i < 6; i++) {
      c.subscribe(me, {}, { shard: `org:${i}` }, () => {});
      await tick(2);
    }
    await tick(100);
    const [asked, opened] = [n, s.history.length];
    await tick(100);
    // It settles: nothing is asked or opened any more.
    expect([n, s.history.length]).toEqual([asked, opened]);
    expect(asked).toBeLessThanOrEqual(8);
    expect(opened).toBe(6);
    if (w.getSnapshot().status === "authenticated") expect(new Set(s.open().map((x) => x.identity?.subject)).size).toBe(1);
    c.close();
  });
});

describe("a token the server refused", () => {
  /** A client whose hello was refused, signed out on its socket. */
  async function refused(s = server()) {
    const x = open(s, jwt("ana", { bad: true }));
    x.watch();
    const seen: string[] = [];
    x.w.subscribe(() => seen.push(x.status()));
    await until(() => x.status() === "refused" && x.shown.at(-1) === null);
    return { ...x, s, seen };
  }

  it("a newer one, whoever asked for it, reaches the socket: a held mutation goes on", async () => {
    const x = await refused();
    const sent = x.c.mutation(send, { channel: "a", body: "held" });
    await tick(10);
    expect(by(x.s)).toEqual([]);
    x.token.now = jwt("ana");
    await x.c.query(me, {}, { transport: "http" });
    await sent;
    await until(() => x.shown.at(-1) === "ana");
    expect([x.status(), by(x.s), x.socket().identity?.subject]).toEqual(["authenticated", ["ana"], "ana"]);
    x.c.close();
  });

  it("a newer one for someone else: the held mutation is refused, and never runs", async () => {
    const x = await refused();
    const held = x.c.mutation(send, { channel: "a", body: "held" }).catch((e: { code: string }) => e.code);
    await tick(10);
    x.token.now = jwt("bob");
    await ask(x.c);
    expect(await held).toBe("identity_changed");
    await until(() => x.shown.at(-1) === "bob");
    expect(by(x.s)).toEqual([]);
    x.c.close();
  });

  it("refused each time: one `auth` per token, the held mutation never runs as nobody, and no loop", async () => {
    const x = await refused();
    void x.c.mutation(send, { channel: "a", body: "held" }).catch(() => {});
    for (let i = 1; i <= 3; i++) {
      x.token.now = jwt("ana", { bad: true, jti: i });
      await ask(x.c);
      await until(() => frames(x.socket(), "auth").length === i && x.status() === "refused");
    }
    // The same one again: nothing to try.
    await ask(x.c);
    await tick(50);
    expect([x.s.history.length, frames(x.socket(), "auth").length, by(x.s)]).toEqual([1, 3, []]);
    x.c.close();
  });

  it("the same token, accepted since: setAuth forgets the refusal", async () => {
    let ok = false;
    const x = await refused(server({ verify: (t) => (ok ? { subject: "ana" } : null) }));
    ok = true;
    x.c.setAuth(() => x.token.now);
    await until(() => x.shown.at(-1) === "ana");
    await until(() => x.status() === "authenticated");
    x.c.close();
  });

  it("the same token, accepted since by a call or by another socket: the socket that was refused gets it too", async () => {
    for (const other of ["call", "socket"]) {
      let ok = false;
      const x = await refused(server({ verify: (t) => (ok ? { subject: "ana" } : null) }));
      ok = true;
      if (other === "call") expect(await x.c.query(me, {}, { transport: "http" })).toBe("ana");
      else x.c.subscribe(me, {}, { shard: "org:other" }, () => {});
      await until(() => x.shown.at(-1) === "ana");
      await until(() => x.status() === "authenticated");
      // On the same socket: no mutation waits for its answer.
      expect(x.s.history.length).toBe(other === "call" ? 1 : 2);
      x.c.close();
    }
  });

  it("refused in an `auth` on an open socket: told; the same user goes on with the older token", async () => {
    const s = server();
    const x = open(s, jwt("ana"));
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    x.token.now = jwt("ana", { bad: true });
    await ask(x.c);
    await until(() => x.status() === "refused");
    expect(x.errors).toEqual(["unauthenticated"]);
    await x.c.mutation(send, { channel: "a", body: "x" });
    expect(by(s)).toEqual(["ana"]);
    // The next one goes to it, with no new socket.
    x.token.now = jwt("ana", { jti: 3 });
    await ask(x.c);
    await until(() => x.status() === "authenticated");
    expect([frames(x.socket(), "auth").length, s.history.length]).toEqual([2, 1]);
    x.c.close();
  });

  it("another user's token refused in an `auth`: the socket is signed out, and goes on as neither", async () => {
    const s = server();
    const x = open(s, jwt("ana"));
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    x.token.now = jwt("bob", { bad: true });
    await ask(x.c);
    await until(() => x.status() === "refused" && x.shown.at(-1) === null);
    expect(x.shown.slice(x.shown.lastIndexOf("ana") + 1)).toEqual(["loading", null]);
    expect(x.socket().identity).toBeNull();
    void x.c.mutation(send, { channel: "a", body: "x" }).catch(() => {});
    await tick(20);
    expect(by(s)).toEqual([]);
    x.c.close();
  });
});

describe("a source that fails while the token runs out", () => {
  it("refused by the server: refused, then authenticated by itself once the source answers", async () => {
    const s = server();
    let fails = false;
    let later = false;
    const exp = Math.floor(Date.now() / 1000) + 3;
    const x = open(s, null, {
      auth: () => {
        if (fails) throw new Error("offline");
        return jwt("ana", { exp: later ? EXP : exp });
      },
      refreshAuthBeforeExpiryMs: 10_000,
    });
    x.watch();
    x.w.subscribe(() => {});
    await until(() => x.shown.at(-1) === "ana");
    fails = true;
    s.expireAuth(SHARD);
    await until(() => x.status() === "refused");
    fails = false;
    later = true;
    // Nobody asks: the renewal is tried again.
    await until(() => x.status() === "authenticated", 6000);
    await until(() => x.socket().identity?.exp === EXP);
    x.c.close();
  }, 10_000);

  it("past its `exp` with nothing refused yet: authenticated, and refreshing until it is asked again and answers", async () => {
    let fails = 0;
    let down = false;
    let exp = Math.floor(Date.now() / 1000) + 1;
    const c = new EmberClient({
      url: "https://ember.test",
      WebSocket: null,
      connectivity: null,
      defaultShard: SHARD,
      onError: () => {},
      auth: () => {
        if (down) {
          fails++;
          throw new Error("offline");
        }
        return jwt("ana", { exp });
      },
    });
    const w = watchAuth(c);
    w.subscribe(() => {});
    await until(() => w.getSnapshot().status === "authenticated");
    down = true;
    await until(() => fails === 1 && Date.now() / 1000 > exp, 4000);
    await tick(5);
    expect(w.getSnapshot()).toEqual({ status: "authenticated", refreshing: true });
    down = false;
    exp = EXP;
    // Nobody asks: the renewal is tried again.
    await until(() => !w.getSnapshot().refreshing, 6000);
    expect(w.getSnapshot()).toEqual({ status: "authenticated", refreshing: false });
    c.close();
  }, 10_000);
});

describe("answers of the shard that cross with another change", () => {
  const opaqueServer = (o: FakeServerOptions = {}) => server({ verify: (t) => (t.startsWith("bad") ? null : { subject: t.split("-")[0]! }), ...o });

  /** ana on the socket, whose answers are held from now on. */
  async function held(s = server(), now = jwt("ana"), opts: Partial<EmberClientOptions> = {}) {
    const x = open(s, now, opts);
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    x.socket().hold();
    const states: string[] = [];
    x.w.subscribe(() => states.push(x.status()));
    return { ...x, s, states };
  }

  it.each([
    ["bob's first token", jwt("bob", { bad: true })],
    ["a renewal of ana's", jwt("ana", { bad: true })],
    ["bob's first token, then nobody", jwt("bob", { bad: true }), null],
  ])("%s, refused after bob's next one went out: that one is not refused", async (_, ...tokens) => {
    const x = await held();
    for (const t of [...tokens, jwt("bob", { jti: 2 })]) {
      x.token.now = t;
      await ask(x.c);
    }
    const sent = x.c.mutation(send, { channel: "a", body: "x" });
    x.socket().release();
    await sent;
    await until(() => x.shown.at(-1) === "bob");
    expect([x.status(), by(x.s), x.states.includes("refused"), x.errors]).toEqual(["authenticated", ["bob"], false, []]);
    x.c.close();
  });

  it("ana's session expires as bob signs in: bob's token is asked for once, and not refused", async () => {
    let asked = 0;
    const x = await held(server(), undefined, { auth: () => (asked++, jwt("ana")) });
    x.s.expireAuth(SHARD);
    asked = 0;
    x.c.setAuth(() => (asked++, jwt("bob")));
    await tick(3);
    x.socket().release();
    await until(() => x.shown.at(-1) === "bob");
    await tick(5);
    expect([asked, x.status(), x.errors]).toEqual([1, "authenticated", []]);
    x.c.close();
  });

  it("the token refused is not the newest any more: the socket gets that one", async () => {
    const x = await held(server({ verify: (t) => (t === jwt("bob", { jti: 1 }) ? null : verify(t)) }));
    x.token.now = jwt("bob", { jti: 1 });
    await ask(x.c);
    // The same user's: only the other shard's socket says it.
    x.token.now = jwt("bob", { jti: 2 });
    x.c.subscribe(me, {}, { shard: "org:other" }, () => {});
    await until(() => x.s.open("org:other")[0]?.identity?.subject === "bob");
    expect(frames(x.socket(), "auth")).toHaveLength(2);
    x.socket().release();
    await until(() => x.shown.at(-1) === "bob");
    expect([x.status(), x.states.includes("refused")]).toEqual(["authenticated", false]);
    x.c.close();
  });

  it("revoked, with the fresh token still to come: a subscription made meanwhile gets nothing of nobody's; given up, it does", async () => {
    vi.useFakeTimers();
    try {
      let bobs = "revoked";
      const s = server({ verify: (t) => ({ subject: t.split("-")[0]! }), revoked: (t) => t.endsWith("revoked") });
      const x = open(s, "ana-1");
      x.watch();
      await vi.advanceTimersByTimeAsync(5);
      expect(x.shown.at(-1)).toBe("ana");
      x.token.now = "x";
      x.c.setAuth(() => `bob-${bobs}`);
      await vi.advanceTimersByTimeAsync(500);
      const late: unknown[] = [];
      x.c.subscribe(mine, {}, {}, (v) => void late.push(v.status === "success" ? v.value : v.status));
      await vi.advanceTimersByTimeAsync(300);
      expect([late, x.shown.at(-1)]).toEqual([[], "loading"]);
      // 63 s of the same answer: signed out on this socket.
      await vi.advanceTimersByTimeAsync(70_000);
      expect([late, x.shown.at(-1), x.status()]).toEqual([["nobody 0"], null, "refused"]);
      bobs = "2";
      await ask(x.c);
      await vi.advanceTimersByTimeAsync(5);
      expect([late.at(-1), x.shown.at(-1), x.status()]).toEqual(["bob 0", "bob", "authenticated"]);
      x.c.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("one-shot queries while the shard has not said who the socket is go over HTTP: never nobody's value for a refused bob", async () => {
    const s = server({ query: true });
    const x = open(s, jwt("ana"));
    await x.c.mutation(send, { channel: "a", body: "x" });
    x.token.now = jwt("bob", { bad: true });
    x.socket().hold();
    await ask(x.c);
    expect(await x.c.query(me, {}).catch((e: { code: string }) => e.code)).toBe("unauthenticated");
    x.c.close();
  });

  it("another opaque token of the same source: the socket serves queries again once the shard took it", async () => {
    const s = opaqueServer({ query: true });
    const x = open(s, "ana-1");
    await x.c.mutation(send, { channel: "a", body: "x" });
    x.token.now = "ana-2";
    await ask(x.c);
    expect(await x.c.query(me, {})).toBe("ana");
    await tick(3);
    const http = s.httpRequests.length;
    expect(await x.c.query(me, {})).toBe("ana");
    expect(s.httpRequests).toHaveLength(http);
    x.c.close();
  });

  it("opaque tokens: signed out, the value of the user before leaves the screen at once", async () => {
    const x = await held(opaqueServer(), "ana-1");
    x.c.clearAuth();
    expect(x.shown.at(-1)).toBe("loading");
    x.c.close();
  });

  it("opaque tokens: a write called under one that was refused for good is not the next one's", async () => {
    const s = opaqueServer();
    const x = open(s, "ana-1");
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    const code = (p: Promise<unknown>) => p.then(() => "ran", (e: { code: string }) => e.code);
    x.token.now = "bad-ana";
    await ask(x.c);
    const before = code(x.c.mutation(send, { channel: "a", body: "x" }));
    await until(() => x.status() === "refused");
    const after = code(x.c.mutation(send, { channel: "a", body: "x" }));
    x.token.now = "bob-1";
    await ask(x.c);
    expect([await before, await after, by(s)]).toEqual(["identity_changed", "identity_changed", []]);
    await x.c.mutation(send, { channel: "a", body: "x" });
    expect(by(s)).toEqual(["bob"]);
    x.c.close();
  });
});

describe("`retryRefusedAuth` (@freecorps/ember-convex-compat)", () => {
  /** Refuses the tokens in `bad` (null: every one), none of them as revoked. */
  const refusing = (bad: string[] | null) => server({ verify: (t) => (bad === null || bad.includes(t) ? null : verify(t)) });

  it("a refused hello starts over with a fresh token: nothing of nobody's is shown, and a write waits", async () => {
    const s = refusing([jwt("ana")]);
    const asked: unknown[] = [];
    const c = makeClient(s, { retryRefusedAuth: true, auth: (o) => (asked.push(o?.fresh), jwt("ana", { jti: asked.length - 1 || undefined! })) });
    const shown: unknown[] = [];
    c.subscribe(me, {}, {}, (x) => void shown.push(x.status === "success" ? x.value : x.status));
    await c.mutation(send, { channel: "a", body: "x" });
    await until(() => shown.at(-1) === "ana");
    expect(shown).not.toContain(null);
    expect(by(s)).toEqual(["ana"]);
    expect(asked).toEqual([undefined, true]);
    c.close();
  });

  it("an `auth` refused on a ready socket, and an action over HTTP: the same", async () => {
    const s = refusing([jwt("bob")]);
    const token = { now: jwt("ana") };
    const asked: unknown[] = [];
    const c = makeClient(s, { retryRefusedAuth: true, auth: (o) => (asked.push(o?.fresh), o?.fresh ? jwt("bob", { jti: 1 }) : token.now) });
    const shown: unknown[] = [];
    c.subscribe(me, {}, {}, (x) => void shown.push(x.status === "success" ? x.value : x.status));
    await until(() => shown.at(-1) === "ana");
    token.now = jwt("bob");
    shown.length = 0;
    await ask(c);
    await c.mutation(send, { channel: "a", body: "x" });
    await until(() => shown.at(-1) === "bob");
    expect(shown).not.toContain(null);
    expect(by(s)).toEqual(["bob"]);
    // Over HTTP: one refusal, one fresh token, the same call again.
    (c as unknown as { token: string }).token = jwt("bob");
    asked.length = 0;
    s.httpRequests.length = 0;
    expect(await c.query(me, {}, { transport: "http" })).toBe("bob");
    expect(asked).toEqual([true]);
    expect(s.httpRequests).toHaveLength(2);
    c.close();
  });

  // A server that refuses every token of one user (a deleted account).
  it.each([[false], [true]])("every token refused, on several shards and over reconnects: the source is not asked for ever (it signs out after three: %s)", async (signsOut) => {
    vi.useFakeTimers();
    try {
      const s = refusing(null);
      const shards = ["org:1", "org:2", "org:3"];
      let n = 0;
      let refused = 0;
      const c: ReturnType<typeof makeClient> = makeClient(s, {
        retryRefusedAuth: true,
        onError: () => {},
        auth: (o) => {
          n++;
          if (signsOut && o?.fresh && ++refused === 3) c.clearAuth();
          return jwt("ana", { jti: n });
        },
      });
      for (const shard of shards) c.subscribe(me, {}, { shard }, () => {});
      // At most the first one and a schedule of 7 for each shard, then nothing by itself.
      await vi.advanceTimersByTimeAsync(70_000);
      let asked = n;
      expect(asked).toBeLessThanOrEqual(signsOut ? 4 : 22);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(n).toBe(asked);
      expect(watchAuth(c).getSnapshot()).toEqual({ status: signsOut ? "unauthenticated" : "refused", refreshing: false });
      // A reconnect tries once more, as long; signed out, never.
      for (let i = 0; i < 3; i++) {
        for (const shard of shards) s.dropAll(shard);
        await vi.advanceTimersByTimeAsync(70_000);
        expect(n - asked).toBeLessThanOrEqual(signsOut ? 0 : 8 * shards.length);
        asked = n;
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(n).toBe(asked);
      }
      c.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a source that takes long, or fails", () => {
  const soon = (s: number) => Math.floor(Date.now() / 1000) + s;
  const http = { url: "https://ember.test", WebSocket: null, connectivity: null, defaultShard: SHARD } as const;

  it("a renewal that hangs past `exp`: refreshing, and the listeners hear when it passes", async () => {
    let n = 0;
    const exp = soon(2);
    const c = new EmberClient({ ...http, auth: () => (n++ ? new Promise<string>(() => {}) : jwt("ana", { exp })) });
    const w = watchAuth(c);
    const told: unknown[] = [];
    w.subscribe(() => told.push([w.getSnapshot(), Date.now() >= exp * 1000]));
    await until(() => told.length === 2, 4000);
    expect(told).toEqual([
      [{ status: "authenticated", refreshing: false }, false],
      [{ status: "authenticated", refreshing: true }, true],
    ]);
    c.close();
  });

  it("no timer is left once nobody listens, or the client is closed", async () => {
    vi.useFakeTimers();
    try {
      const c = new EmberClient({ ...http, refreshAuthBeforeExpiryMs: false, auth: () => jwt("ana", { exp: soon(100) }) });
      const w = watchAuth(c);
      const off = w.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(5);
      expect(vi.getTimerCount()).toBe(1);
      off();
      expect(vi.getTimerCount()).toBe(0);
      w.subscribe(() => {});
      expect(vi.getTimerCount()).toBe(1);
      c.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["hidden", "background", "foreground"],
    ["offline", "offline", "online"],
  ] as const)("the retries of a source that fails wait while the page is %s, and one goes as soon as it is back", async (_, gone, back) => {
    vi.useFakeTimers();
    try {
      let emit!: (e: ConnectivityEvent) => void;
      let n = 0;
      let down = false;
      const c = new EmberClient({
        ...http,
        connectivity: { subscribe: (e) => ((emit = e), () => {}) },
        onError: () => {},
        auth: () => {
          n++;
          if (down) throw new Error("no network");
          return jwt("ana", { exp: down ? 0 : EXP, jti: n, ...(n === 1 ? { exp: soon(40) } : {}) });
        },
      });
      const w = watchAuth(c);
      w.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(1);
      down = true;
      emit(gone);
      await vi.advanceTimersByTimeAsync(60_000);
      // The renewal itself, and no retry of it.
      expect(n).toBe(2);
      expect(w.getSnapshot()).toEqual({ status: "authenticated", refreshing: true });
      down = false;
      emit(back);
      await vi.advanceTimersByTimeAsync(1);
      expect([n, w.getSnapshot()]).toEqual([3, { status: "authenticated", refreshing: false }]);
      c.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queries go out all the same, and onError hears of each failure once", async () => {
    const s = server({ queryBatch: true });
    const errors: string[] = [];
    let down = true;
    const c = makeClient(s, {
      onError: (e) => errors.push(`${e.code}: ${e.message}`),
      auth: async () => {
        await tick(2);
        if (down) throw new Error("the provider is down");
        return jwt("ana");
      },
    });
    const ask = () => c.query(me, {}, { transport: "http" });
    const said = "auth_failed: the auth token could not be fetched, so a query was sent signed out: the provider is down";
    expect(await Promise.all([ask(), ask(), c.query(mine, {}, { shard: "org:other" })])).toEqual([null, null, "nobody 0"]);
    expect(errors).toEqual([said]);
    expect(await ask()).toBeNull();
    expect(errors).toEqual([said, said]);
    down = false;
    expect(await ask()).toBe("ana");
    expect(errors).toHaveLength(2);
    c.close();
  });

  it("a write called while a new source fails waits, runs as who it then says, and is stored as theirs", async () => {
    const s = server();
    const put: unknown[] = [];
    const pendingStorage = new MemoryPendingStorage();
    const keep = pendingStorage.put.bind(pendingStorage);
    pendingStorage.put = (r) => (put.push(r.identity?.subject ?? null), keep(r));
    const x = open(s, jwt("ana"), { storage: pendingStorage });
    x.watch();
    await until(() => x.shown.at(-1) === "ana");
    let down = true;
    x.c.setAuth(() => {
      if (down) throw new Error("offline");
      return jwt("bob");
    });
    const sent = x.c.mutation(send, { channel: "a", body: "x" });
    await tick(20);
    expect([by(s), put]).toEqual([[], [null]]);
    down = false;
    // Nobody asks: the source is tried again for it.
    await sent;
    expect([by(s), put]).toEqual([["bob"], [null, "bob"]]);
    x.c.close();
  }, 10_000);

  it("a token that HTTP takes and a socket refuses is not sent to the socket at every call", async () => {
    const s = server();
    const ok = (async () => new Response('{"ok":true,"value":1}')) as unknown as typeof fetch;
    const x = open(s, jwt("ana", { bad: true }), { fetch: ok });
    x.watch();
    await until(() => x.status() === "refused");
    const seen: string[] = [];
    x.w.subscribe(() => seen.push(x.status()));
    for (let i = 0; i < 10; i++) {
      await x.c.query(me, {}, { transport: "http" });
      await tick(3);
    }
    // Once (the refusal may have been the moment's), then not before a while.
    expect([frames(x.socket(), "auth").length, seen]).toEqual([1, ["authenticated", "refused"]]);
    x.c.close();
  });
});

it("a listener that throws is reported, and neither the token nor the other listeners are lost", async () => {
  const s = server();
  const x = open(s, jwt("ana"));
  const told: string[] = [];
  x.w.subscribe(() => {
    throw new Error("a listener of the app");
  });
  x.w.subscribe(() => told.push(x.status()));
  x.watch();
  await until(() => x.shown.at(-1) === "ana");
  expect(told.at(-1)).toBe("authenticated");
  expect(new Set(x.errors)).toEqual(new Set(["listener_error"]));
  x.c.close();
});

it("setAuth while a socket opens: its hello never carries the token of the source before", async () => {
  const s = server({ openDelayMs: 20 });
  const x = open(s, jwt("ana"));
  x.watch();
  await until(() => s.history.length === 1);
  await tick(5);
  let give!: (t: string) => void;
  x.c.setAuth(() => new Promise<string>((r) => (give = r)));
  await tick(60);
  give(jwt("bob"));
  await until(() => x.shown.at(-1) === "bob");
  expect(s.history.flatMap((h) => frames(h, "hello")).map((m) => m.token).filter(Boolean)).not.toContain(jwt("ana"));
  expect(x.shown).not.toContain("ana");
  x.c.close();
});

describe("the mark of a timed renewal (#243)", () => {
  const near = () => Math.floor(Date.now() / 1000) + 31;
  /** What the source was asked with, and the timer that asks again (`armRefresh`), run now. */
  const setup = (exp: number, subscribe: boolean) => {
    const s = server();
    const asked: unknown[][] = [];
    const c = makeClient(s, { auth: (...o) => (asked.push(o), jwt("ana", { exp, jti: asked.length })) });
    if (subscribe) c.subscribe(me, {}, {}, () => {});
    return { s, c, asked };
  };

  it("said of a token about to end while a socket is open, and of nothing else", async () => {
    const { s, c, asked } = setup(near(), true);
    await until(() => s.open(SHARD).some((x) => x.identity?.subject === "ana"));
    expect(asked).toEqual([[]]);
    await until(() => asked.length > 1, 5_000);
    expect(asked[1]).toEqual([{ renewal: true }]);
    // The app's own call, as after a change of organization.
    c.setAuth((...o) => (asked.push(o), jwt("ana", { org: "b" })));
    await until(() => asked.length > 2);
    expect(asked[2]).toEqual([]);
    c.close();
  });

  it("not without a socket, nor of a token that ended long ago (a night asleep): the shard may be asleep too", async () => {
    const idle = setup(near(), false);
    await ask(idle.c);
    await until(() => idle.asked.length > 1, 5_000);
    expect(idle.asked).toEqual([[], []]);
    idle.c.close();
    const { s, c, asked } = setup(near(), true);
    await until(() => s.open(SHARD).length === 1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 3_600_000);
    try {
      await until(() => asked.length > 1, 5_000);
      expect(asked[1]).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      c.close();
    }
  });
});
