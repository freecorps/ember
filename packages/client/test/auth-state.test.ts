// `watchAuth`: whether the client is signed in, without a connection to learn it. While it says `authenticated` nothing
// leaves without the token.
import { describe, expect, it } from "vitest";
import { EmberClient, unsafeRef, watchAuth, type AuthState } from "../src/index.ts";
import type { FakeSocket } from "../src/testing.ts";
import { holdOpening, makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const me = unsafeRef<"query">("users:me");
const list = unsafeRef<"query">("messages:list");
const EXP = 4_000_000_000;

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};
/** Every state from now on, in order, and the last one a listener was told of: `authenticated*` is one that refreshes. */
function follow(c: EmberClient) {
  const w = watchAuth(c);
  const name = (s: AuthState) => s.status + (s.refreshing ? "*" : "");
  let last = w.getSnapshot();
  const seen = [name(last)];
  const off = w.subscribe(() => seen.push(name((last = w.getSnapshot()))));
  return { seen, off, now: () => last, read: () => w.getSnapshot() };
}
/** Who each `sub` of a socket ran as: the token of the `hello` or `auth` before it. */
function subsAs(s: FakeSocket): Array<string | null> {
  let token: string | null = null;
  return s.sent.flatMap((m) => {
    if (m === "ping") return [];
    if (m.t === "hello" || m.t === "auth") token = m.token ?? null;
    return m.t === "sub" ? [token] : [];
  });
}

describe("watchAuth", () => {
  it("no source: unauthenticated; a slow token: loading until it is here, and no query leaves before it", async () => {
    const server = messagesServer();
    const c = makeClient(server);
    const f = follow(c);
    expect(f.seen).toEqual(["unauthenticated"]);
    const token = deferred<string>();
    c.setAuth(() => token.promise);
    expect(f.seen.at(-1)).toBe("loading");
    c.subscribe(me, {}, {}, () => {});
    await tick(20);
    expect(f.seen.at(-1)).toBe("loading");
    expect(server.history.flatMap((s) => s.sent)).toEqual([]);
    token.resolve(`user:ana:${EXP}`);
    await until(() => f.now().status === "authenticated");
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    expect(server.history.flatMap(subsAs)).toEqual([`user:ana:${EXP}`]);
    expect(f.seen).toEqual(["unauthenticated", "loading", "authenticated"]);
    c.close();
  });

  it("opens no connection, and asks a source given to the constructor", async () => {
    const server = messagesServer();
    const c = makeClient(server, { auth: () => `user:ana:${EXP}` });
    const f = follow(c);
    await until(() => f.now().status === "authenticated");
    await tick(20);
    expect(server.history).toHaveLength(0);
    expect(server.httpRequests).toHaveLength(0);
    c.close();
  });

  it("a query asked for as it turns authenticated runs with the token, on a socket that was open signed out", async () => {
    const server = messagesServer();
    const c = makeClient(server);
    c.subscribe(list, { channel: "a" }, {}, () => {});
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    const w = watchAuth(c);
    const token = deferred<string>();
    c.setAuth(() => token.promise);
    let asked = false;
    w.subscribe(() => {
      if (asked || w.getSnapshot().status !== "authenticated") return;
      asked = true;
      c.subscribe(me, {}, {}, () => {});
    });
    token.resolve(`user:ana:${EXP}`);
    await until(() => server.open(SHARD)[0]?.subs.size === 2);
    expect(subsAs(server.history[0]!)).toEqual([null, `user:ana:${EXP}`]);
    c.close();
  });

  it("a source that answers null, then a token: open sockets get it before it says authenticated", async () => {
    const server = messagesServer();
    let token: string | null = null;
    const c = makeClient(server, { auth: () => token });
    const f = follow(c);
    c.subscribe(list, { channel: "a" }, {}, () => {});
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    expect(f.now().status).toBe("unauthenticated");
    token = `user:ana:${EXP}`;
    // Another shard's socket asks the source again.
    c.subscribe(me, {}, { shard: "org:other" }, () => {});
    await until(() => f.now().status === "authenticated");
    await until(() => server.open(SHARD)[0]?.identity?.subject === "ana");
    c.close();
  });

  it.each([
    ["is not open yet", false],
    ["has not answered its signed-out hello", true],
  ])("the same while a socket %s: it runs with the token", async (_, hello) => {
    const server = messagesServer();
    const open = hello ? undefined : holdOpening(server);
    let token: string | null = null;
    let asked = 0;
    const c = makeClient(server, { auth: () => (asked++, token), httpFirst: false });
    const f = follow(c);
    const values: unknown[] = [];
    c.subscribe(me, {}, {}, (s) => void (s.value !== undefined && values.push(s.value)));
    await until(() => server.history.length === 1);
    const first = server.history[0]!;
    if (hello) {
      first.holdIncoming();
      await until(() => !!first.heldIncoming?.length);
      expect(JSON.parse(first.heldIncoming![0]!)).not.toHaveProperty("token");
    } else {
      // The socket's own ask of the source, answered null too.
      await until(() => asked === 2);
      await tick(5);
      expect(first.readyState).toBe(0);
    }
    token = `user:ana:${EXP}`;
    // Another call asks the source again.
    await c.query(list, { channel: "a" }, { transport: "http" });
    if (hello) {
      // That socket still runs signed out: it gets the token as soon as it answers.
      expect(f.now().status).toBe("loading");
      first.releaseIncoming();
    }
    open?.();
    await until(() => f.now().status === "authenticated");
    await until(() => server.open(SHARD)[0]?.identity?.subject === "ana");
    await until(() => values.at(-1) === "ana");
    expect(server.history).toHaveLength(1);
    c.close();
  });

  it("a token that the server refuses: authenticated, then refused; another source's token: authenticated again", async () => {
    const server = messagesServer();
    const errors: string[] = [];
    const c = makeClient(server, { auth: () => "forged", onError: (e) => errors.push(e.code) });
    const f = follow(c);
    await until(() => f.now().status === "authenticated");
    c.subscribe(me, {}, {}, () => {});
    await until(() => f.now().status === "refused");
    expect(errors).toEqual(["unauthenticated"]);
    c.setAuth(() => `user:ana:${EXP}`);
    await until(() => f.now().status === "authenticated");
    await until(() => server.open(SHARD)[0]?.identity?.subject === "ana");
    expect(f.seen.filter((s, i) => s !== f.seen[i - 1])).toEqual(["loading", "authenticated", "refused", "loading", "authenticated"]);
    c.close();
  });

  it("refused over HTTP: the same, once a newer token was refused too", async () => {
    const server = messagesServer();
    const tokens = ["forged:1", "forged:2"];
    const c = makeClient(server, { auth: () => tokens.shift() ?? "forged:2" });
    const f = follow(c);
    await until(() => f.now().status === "authenticated");
    await expect(c.query(me, {}, { transport: "http" })).rejects.toMatchObject({ code: "unauthenticated" });
    expect(server.httpRequests.map((r) => r.authorization)).toEqual(["Bearer forged:1", "Bearer forged:2"]);
    expect(f.now().status).toBe("refused");
    c.close();
  });

  it("an expired token with a newer one: refreshing meanwhile, and never signed out", async () => {
    const server = messagesServer();
    let next: ReturnType<typeof deferred<string>> | undefined;
    const c = makeClient(server, { auth: () => (next ? next.promise : `user:ana:${EXP}`) });
    const f = follow(c);
    c.subscribe(me, {}, {}, () => {});
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    next = deferred<string>();
    server.expireAuth(SHARD);
    await until(() => f.now().refreshing);
    next.resolve(`user:ana:${EXP + 1}`);
    await until(() => !f.now().refreshing);
    expect(f.seen).toEqual(["loading", "authenticated", "authenticated*", "authenticated"]);
    c.close();
  });

  it("a source asked again with nothing refused is not refreshing", async () => {
    const c = new EmberClient({ url: "https://ember.test", WebSocket: null, connectivity: null, defaultShard: SHARD, auth: () => (next ? next.promise : "t:1") });
    let next: ReturnType<typeof deferred<string>> | undefined;
    const f = follow(c);
    await until(() => f.now().status === "authenticated");
    next = deferred<string>();
    // What the timer of a renewal ahead of `exp` does.
    const renewed = (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    expect(f.read()).toEqual({ status: "authenticated", refreshing: false });
    next.resolve("t:2");
    await renewed;
    expect(f.seen).toEqual(["loading", "authenticated"]);
    c.close();
  });

  it("an expired token and nothing newer: refused", async () => {
    const server = messagesServer();
    const c = makeClient(server, { auth: () => `user:ana:${EXP}`, onError: () => {} });
    const f = follow(c);
    c.subscribe(me, {}, {}, () => {});
    await until(() => server.open(SHARD)[0]?.subs.size === 1);
    server.expireAuth(SHARD);
    await until(() => f.now().status === "refused");
    c.close();
  });

  it.each([["accepted", 200, "authenticated"], ["refused", 401, "refused"]])("a late refusal of a token replaced meanwhile says nothing of the one in use, which was %s", async (_, status, now) => {
    const refused = () => new Response(JSON.stringify({ ok: false, error: { code: "unauthenticated", message: "invalid token" } }), { status: 401 });
    const late = deferred<Response>();
    const c = new EmberClient({
      url: "https://ember.test",
      WebSocket: null,
      connectivity: null,
      defaultShard: SHARD,
      auth: () => "old",
      fetch: (async (_url: string, init: RequestInit) => {
        if (new Headers(init.headers).get("authorization") === "Bearer old") return late.promise;
        return status === 401 ? refused() : new Response(JSON.stringify({ ok: true, value: null }));
      }) as unknown as typeof fetch,
    });
    const f = follow(c);
    await until(() => f.now().status === "authenticated");
    const old = c.query(me, {}).catch((e: unknown) => e);
    await tick();
    c.setAuth(() => "new");
    await c.query(me, {}).catch((e: unknown) => e);
    await until(() => f.now().status === now);
    late.resolve(refused());
    await old;
    expect([f.now().status, f.read().status]).toEqual([now, now]);
    c.close();
  });

  it("a source that answers null, then a token to a call over HTTP: told, with no socket", async () => {
    const server = messagesServer();
    let token: string | null = null;
    const c = new EmberClient({ url: "https://ember.test", WebSocket: null, connectivity: null, defaultShard: SHARD, fetch: server.fetch, auth: () => token });
    const f = follow(c);
    await until(() => f.now().status === "unauthenticated");
    token = `user:ana:${EXP}`;
    expect(await c.query(me, {})).toBe("ana");
    expect(f.now().status).toBe("authenticated");
    c.close();
  });

  it("a source that throws stays loading until it answers; signing out is unauthenticated; nothing after unsubscribe", async () => {
    const server = messagesServer();
    let fails = true;
    const errors: string[] = [];
    const c = makeClient(server, {
      auth: () => {
        if (fails) throw new Error("offline");
        return `user:ana:${EXP}`;
      },
      onError: (e) => errors.push(e.code),
    });
    const f = follow(c);
    await until(() => errors.includes("auth_failed"));
    expect(f.now().status).toBe("loading");
    fails = false;
    c.subscribe(me, {}, {}, () => {});
    await until(() => f.now().status === "authenticated");
    c.clearAuth();
    expect(f.now()).toEqual({ status: "unauthenticated", refreshing: false });
    const n = f.seen.length;
    f.off();
    c.setAuth(() => `user:bob:${EXP}`);
    await until(() => f.read().status === "authenticated");
    expect(f.seen).toHaveLength(n);
    c.close();
  });
});
