// Who each socket runs as when the token source answers for someone else, or gives a newer token after a refusal: every
// open socket gets it before `watchAuth` says so, nothing of the user before is shown or stored as the next one's, and
// no source, however it answers, makes the client reconnect in a loop.
import { describe, expect, it, vi } from "vitest";
import { EmberClient, MemoryPendingStorage, memorySnapshotCache, unsafeRef, watchAuth, type EmberClientOptions, type QueryUpdate, type StorageAdapter } from "../src/index.ts";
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

  it("refused each time: one socket per token, the held mutation never runs as nobody, and no loop", async () => {
    const x = await refused();
    void x.c.mutation(send, { channel: "a", body: "held" }).catch(() => {});
    for (let i = 1; i <= 3; i++) {
      x.token.now = jwt("ana", { bad: true, jti: i });
      await ask(x.c);
      await until(() => x.s.history.length === 1 + i && x.status() === "refused" && x.socket()?.subs.size === 1);
    }
    // The same one again: nothing to try.
    await ask(x.c);
    await tick(50);
    expect([x.s.history.length, by(x.s)]).toEqual([4, []]);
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
