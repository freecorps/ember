/**
 * `defineApp({ admitShard })` and `tokenInUpgrade` (#1043) against the real runtime: who may reach a shard is judged by the token that comes
 * with the upgrade, and a shard that nobody may reach is never made.
 */
import { env, listDurableObjectIds, SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { EmberClient, memorySnapshotCache, unsafeRef, watchAuth, type EmberClientOptions } from "../../src/index.ts";
import { FakeBrowser } from "../../src/testing.ts";
import { upgradeProtocols } from "../../src/upgrade.ts";
import { upgradeOffer } from "../../../runtime/src/upgrade.ts";
import { SelfWebSocket } from "./socket.ts";
import { orgLimit, orgsThere, shutRooms } from "./worker.ts";

const ns = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
const exists = async (shard: string) => {
  const id = ns.idFromName(shard);
  return (await listDurableObjectIds(ns)).some((x) => x.equals(id));
};
const jwt = (sub: string, end = "good") => `x.${btoa(JSON.stringify({ sub })).replace(/=+$/, "")}.${end}`;
const whose = unsafeRef<"query">("whose:page");
/** A client whose refused socket would wait far longer than a test for its next try. */
const PATIENT = { backoff: { initialMs: 60_000, maxMs: 60_000 } };
const open: EmberClient[] = [];
function client(shard: string, token: string | null, o: Partial<EmberClientOptions> = {}) {
  const errors: string[] = [];
  const c = new EmberClient({
    url: "http://ember", WebSocket: SelfWebSocket, connectivity: null, httpFirst: false, defaultShard: shard, tokenInUpgrade: true, backoff: { initialMs: 5, maxMs: 20 },
    onError: (e) => void errors.push(e.code),
    ...(token ? { auth: async () => token } : {}),
    ...o,
  });
  open.push(c);
  const w = c.watchQuery(whose, { closed: [] });
  const seen: unknown[] = [];
  const end = w.subscribe(() => void seen.push(w.getSnapshot().value));
  return { c, errors, seen, end, now: () => w.getSnapshot() };
}
const shares = (browser: FakeBrowser) => {
  const { locks, BroadcastChannel } = browser.tab();
  return { locks, BroadcastChannel, lifecycle: false, clientIdTimeoutMs: 60_000, openTimeoutMs: 60_000 };
};
const until = (f: () => unknown) => expect.poll(f, { timeout: 4_000, interval: 5 });
const refused = async (x: ReturnType<typeof client>) => {
  await until(() => x.now().status).toBe("error");
  expect(x.now().error).toMatchObject({ code: "shard_refused" });
  expect(x.errors).toContain("shard_refused");
};

it("the token goes with the upgrade: its user reaches the room, and nobody else makes it", async () => {
  const user = crypto.randomUUID();
  const shard = `room:of-${user}`;
  // A client that gives its token once it is connected is anonymous when its socket opens. So is one whose token is no JWT.
  const [none, other, late, session] = [client(shard, null), client(shard, jwt("eve")), client(shard, jwt(user), { tokenInUpgrade: false }), client(shard, `good:${user}`)];
  for (const x of [none, other, late, session]) await refused(x);
  for (const x of [late, session]) expect(x.now().error?.message).toMatch(/tokenInUpgrade: true, and a JWT/);
  expect(await exists(shard)).toBe(false);

  const own = client(shard, jwt(user));
  await until(() => own.now().value).toBe(`${user}'s page`);
  expect(own.errors).toEqual([]);
  expect(await exists(shard)).toBe(true);
  expect(SelfWebSocket.log.filter((s) => s.url.includes("token") || s.url.includes(".good"))).toEqual([]);
  for (const c of open.splice(0)) c.close();
});

it("a refused client gets in at once when its user signs in, whatever its backoff", async () => {
  const user = crypto.randomUUID();
  const x = client(`room:of-${user}`, null, PATIENT);
  await refused(x);
  x.c.setAuth(async () => jwt(user));
  await until(() => x.now().value).toBe(`${user}'s page`);
  x.c.close();
});

it("the source is replaced while its token is awaited: the socket opens with the new one's", async () => {
  const user = crypto.randomUUID();
  let answer!: (t: string) => void;
  let asked = false;
  const x = client(`room:of-${user}`, null, { ...PATIENT, auth: () => ((asked = true), new Promise<string>((ok) => (answer = ok))) });
  await until(() => asked).toBe(true);
  let later!: (t: string) => void;
  x.c.setAuth(() => new Promise<string>((ok) => (later = ok)));
  answer(jwt("eve"));
  await until(() => typeof later).toBe("function");
  later(jwt(user));
  await until(() => x.now().value).toBe(`${user}'s page`);
  expect(x.errors).toEqual([]);
  x.c.close();
});

it("a token that is no longer good is said to be: the source is asked for a fresh one", async () => {
  const user = crypto.randomUUID();
  const x = client(`room:of-${user}`, null, { ...PATIENT, retryRefusedAuth: true, auth: async (o) => jwt(user, o?.fresh ? "good" : "bad") });
  await until(() => x.now().value).toBe(`${user}'s page`);
  x.c.close();
  // Without that option the client is told so, and that nobody gets in there.
  const y = client(`room:of-${crypto.randomUUID()}`, jwt(user, "bad"), PATIENT);
  await refused(y);
  expect(y.errors).toEqual(["unauthenticated", "shard_refused"]);
  y.c.close();
});

it("a source whose tokens all differ does not end the backoff of the shards that refuse them", async () => {
  // Opaque tokens minted at each call, tokens with a claim that moves, and ones that are never good; two shards, which share the source.
  const moving = (n: number) => `x.${btoa(JSON.stringify({ sub: "eve", n })).replace(/=+$/, "")}.good`;
  for (const mint of [(n: number) => `good:eve-${n}`, moving, (n: number) => jwt("eve", `bad${n}`)]) {
    const [one, two] = [`room:of-${crypto.randomUUID()}`, `room:of-${crypto.randomUUID()}`];
    let n = 0;
    // The waits of a shard end at 2, 8, 32, 128, 512 and 2048 ms: once the last is asked for, the sixth try was refused.
    const waits = vi.spyOn(globalThis, "setTimeout");
    const x = client(one, null, { auth: async () => mint(n++), backoff: { initialMs: 2, factor: 4, maxMs: 2_048 } });
    x.c.watchQuery(whose, { closed: [] }, { shard: two }).subscribe(() => undefined);
    await until(() => waits.mock.calls.some(([, ms]) => ms! >= 1_024 && ms! <= 2_048)).toBe(true);
    waits.mockRestore();
    const opened = SelfWebSocket.log.filter((s) => s.url.includes(encodeURIComponent(one)) || s.url.includes(encodeURIComponent(two)));
    // Six of each shard at most, and one.
    expect(opened.length).toBeLessThanOrEqual(13);
    x.c.close();
  }
});

it("a refused client whose token was bad gets in at once with another of the same user", async () => {
  const user = crypto.randomUUID();
  let end = "bad";
  const x = client(`room:of-${user}`, null, { ...PATIENT, auth: async () => jwt(user, end) });
  await refused(x);
  end = "good";
  x.c.setAuth(async () => jwt(user, end));
  await until(() => x.now().value).toBe(`${user}'s page`);
  x.c.close();
});

it("the source is replaced, and the one before fails: nobody waits for the backoff", async () => {
  const user = crypto.randomUUID();
  let fail: ((e: Error) => void) | undefined;
  const x = client(`room:of-${user}`, null, { ...PATIENT, auth: () => new Promise<string>((_, no) => (fail = no)) });
  await until(() => typeof fail).toBe("function");
  let later!: (t: string) => void;
  x.c.setAuth(() => new Promise<string>((ok) => (later = ok)));
  fail!(new Error("the session ended"));
  await until(() => typeof later).toBe("function");
  later(jwt(user));
  await until(() => x.now().value).toBe(`${user}'s page`);
  expect(x.errors).toEqual([]);
  x.c.close();
});

it("the source gives another token while the socket opens: the refusal is of the one that was offered", async () => {
  const user = crypto.randomUUID();
  let [n, asked] = [0, false];
  // Another shard's socket asks the source, before this one has said `hello`.
  const another = () => {
    if (asked) return;
    asked = true;
    x.c.watchQuery(whose, { closed: [] }, { shard: `room:${crypto.randomUUID()}` }).subscribe(() => undefined);
  };
  class Watched extends SelfWebSocket {
    constructor(url: string, protocols?: string[]) {
      super(url, protocols);
      queueMicrotask(another);
    }
  }
  const x = client(`room:of-${user}`, null, { ...PATIENT, WebSocket: Watched, auth: async () => jwt(n++ ? user : "eve") });
  await until(() => x.now().value).toBe(`${user}'s page`);
  expect(x.errors).toEqual([]);
  x.c.close();
});

it("the token offered was no longer good, and `hello` has a newer one: nobody is told that this one is refused", async () => {
  const user = crypto.randomUUID();
  let asked = false;
  class Watched extends SelfWebSocket {
    constructor(url: string, protocols?: string[]) {
      super(url, protocols);
      queueMicrotask(() => {
        if (asked) return;
        asked = true;
        x.c.watchQuery(whose, { closed: [] }, { shard: `room:${crypto.randomUUID()}` }).subscribe(() => undefined);
      });
    }
  }
  const x = client(`room:of-${user}`, null, { ...PATIENT, WebSocket: Watched, auth: async () => jwt(user, asked ? "good" : "bad") });
  const auth = watchAuth(x.c);
  const states: string[] = [];
  auth.subscribe(() => void states.push(auth.getSnapshot().status));
  await until(() => x.now().value).toBe(`${user}'s page`);
  expect([states.includes("refused"), x.errors]).toEqual([false, []]);
  x.c.close();
});

it("another token comes between the refusal and the end of the socket: no waiting", async () => {
  const user = crypto.randomUUID();
  /** Its `close` comes when the test says so: in a browser, a round trip after the frame. */
  let end: (() => void) | undefined;
  class Far extends SelfWebSocket {
    constructor(url: string, protocols?: string[]) {
      super(url, protocols);
      let told: ((e: unknown) => void) | null = null;
      Object.defineProperty(this, "onclose", { get: () => told && ((e: unknown) => void (end ??= () => told?.(e))), set: (f) => void (told = f) });
    }
  }
  let who = "eve";
  const x = client(`room:of-${user}`, null, { ...PATIENT, WebSocket: Far, auth: async () => jwt(who) });
  await refused(x);
  await until(() => typeof end).toBe("function");
  who = user;
  // Another shard's socket asks the source.
  const other = x.c.watchQuery(whose, { closed: [] }, { shard: `room:${crypto.randomUUID()}` });
  other.subscribe(() => undefined);
  await until(() => other.getSnapshot().value).toBe(`${user}'s page`);
  end!();
  await until(() => x.now().value).toBe(`${user}'s page`);
  x.c.close();
});

it("a subscription made while a refused socket waits is refused too, but not by what was said to who was there before", async () => {
  const user = crypto.randomUUID();
  const x = client(`room:of-${user}`, jwt("eve"), PATIENT);
  await refused(x);
  const late = (n: string) => {
    const w = x.c.watchQuery(whose, { closed: [n] });
    w.subscribe(() => undefined);
    return w;
  };
  expect(late("a").getSnapshot()).toMatchObject({ status: "error", error: { code: "shard_refused" } });
  let answer!: (t: string) => void;
  x.c.setAuth(() => new Promise<string>((ok) => (answer = ok)));
  const theirs = late("b");
  expect(theirs.getSnapshot().status).toBe("loading");
  await until(() => typeof answer).toBe("function");
  answer(jwt(user));
  await until(() => theirs.getSnapshot().value).toBe(`${user}'s page`);
  x.c.close();
});

it("what is mounted again after a refusal (an error boundary) asks again, and is let in", async () => {
  const user = crypto.randomUUID();
  shutRooms.add(`of-${user}`);
  // (Slow, as a browser's: a try that nobody waits for any more opens no socket.)
  const auth = () => new Promise<string>((ok) => setTimeout(ok, 5, jwt(user)));
  const x = client(`room:of-${user}`, null, { auth });
  /** Ends at its first answer, as `useQuery` does where it throws the error. */
  const mounted = () => new Promise<unknown>((ok) => {
    const w = x.c.watchQuery(whose, { closed: ["again"] });
    let end: (() => void) | undefined;
    const look = () => {
      const s = w.getSnapshot();
      if (s.status === "loading") return;
      ok(s.error ? (s.error as { code?: string }).code : s.value);
      queueMicrotask(() => end?.());
    };
    end = w.subscribe(look);
    look();
  });
  x.end();
  expect(await mounted()).toBe("shard_refused");
  shutRooms.delete(`of-${user}`);
  // The first may still be told what was said before; what is asked after is the next try.
  await until(async () => await mounted()).toBe(`${user}'s page`);
  x.c.close();
});

it("the HTTP answer of a subscription made while a refused socket waits is shown", async () => {
  const user = crypto.randomUUID();
  shutRooms.add(`of-${user}`);
  const x = client(`room:of-${user}`, jwt(user), { ...PATIENT, httpFirst: true, fetch: ((url: string, init: RequestInit) => SELF.fetch(url, init)) as never });
  await refused(x);
  shutRooms.delete(`of-${user}`);
  const late = x.c.watchQuery(whose, { closed: ["late"] });
  late.subscribe(() => undefined);
  await until(() => late.getSnapshot().value).toBe(`${user}'s page`);
  x.c.close();
});

it("a value kept from before is not shown beside the refusal", async () => {
  const user = crypto.randomUUID();
  const room = `of-${user}`;
  const cache = memorySnapshotCache();
  const before = client(`room:${room}`, jwt(user), { snapshotCache: cache });
  await until(() => before.now().value).toBe(`${user}'s page`);
  before.c.close();
  shutRooms.add(room);
  const x = client(`room:${room}`, jwt(user), { snapshotCache: cache, ...PATIENT });
  await refused(x);
  // It was there, and went.
  expect([x.seen.includes(`${user}'s page`), x.now().value]).toEqual([true, undefined]);
  x.c.close();
  shutRooms.delete(room);
});

it("tabs that share a socket: the leader opens it with their token, and a refusal reaches each", async () => {
  const user = crypto.randomUUID();
  const browser = new FakeBrowser();
  const tab = (token: string) => client(`room:of-${user}`, token, { multiTab: shares(browser) });
  const [a, b] = [tab(jwt(user)), tab(jwt(user))];
  for (const t of [a, b]) await until(() => t.now().value).toBe(`${user}'s page`);
  expect(SelfWebSocket.log.filter((s) => s.url.includes(user))).toHaveLength(1);
  const [eve, too] = [tab(jwt("eve")), tab(jwt("eve"))];
  for (const t of [eve, too]) await refused(t);
  for (const t of [a, b, eve, too]) t.c.close();
});

/** Sockets whose frames wait for the test, from the first one of `held` until `go()`: in a browser they take a round trip. */
function slow() {
  const late: Array<() => void> = [];
  let going = false;
  class Slow extends SelfWebSocket {
    constructor(url: string, protocols?: string[]) {
      super(url, protocols);
      for (const name of ["onmessage", "onclose"] as const) {
        let told: ((e: unknown) => void) | null = null;
        Object.defineProperty(this, name, { get: () => told && ((e: unknown) => void (going ? told?.(e) : late.push(() => told?.(e)))), set: (f) => void (told = f) });
      }
    }
  }
  return { Slow, late, go: () => ((going = true), late.splice(0).forEach((f) => f())) };
}

it("tabs that share a socket: one whose token is no longer good does not speak for another of the same user", async () => {
  const user = crypto.randomUUID();
  const browser = new FakeBrowser();
  const { Slow, late, go } = slow();
  const tab = (end: string) => client(`room:of-${user}`, jwt(user, end), { multiTab: { ...shares(browser), name: user }, WebSocket: Slow });
  const bad = tab("bad");
  await until(() => bad.c.tabRole).toBe("leader");
  await until(() => late.length).toBeGreaterThan(0);
  const good = tab("good");
  const auth = watchAuth(good.c);
  const states: string[] = [];
  auth.subscribe(() => void states.push(auth.getSnapshot().status));
  // It said hello on the leader's socket, whose refusal has not come yet. (This channel is told after the leader's.)
  const said: string[] = [];
  new (browser.tab().BroadcastChannel)(`ember-ws:${user}:leader`).addEventListener("message", (e) => void said.push(JSON.stringify(e.data)));
  await until(() => said.some((x) => x.includes('\\"t\\":\\"hello\\"'))).toBe(true);
  expect(SelfWebSocket.log.filter((s) => s.url.includes(user)).length).toBe(1);
  go();
  await until(() => good.now().value).toBe(`${user}'s page`);
  expect([states.includes("refused"), good.errors]).toEqual([false, []]);
  expect(bad.errors).toContain("unauthenticated");
  for (const t of [bad, good]) t.c.close();
});

it("the source is replaced while a refusal is on its way: the next user is not told what was said to the one before", async () => {
  const user = crypto.randomUUID();
  const { Slow, late, go } = slow();
  const x = client(`room:of-${user}`, jwt("eve"), { ...PATIENT, WebSocket: Slow });
  await until(() => late.length).toBeGreaterThan(0);
  let answer!: (t: string) => void;
  x.c.setAuth(() => new Promise<string>((ok) => (answer = ok)));
  const told: unknown[] = [];
  const w = x.c.watchQuery(whose, { closed: ["next"] });
  w.subscribe(() => void told.push(w.getSnapshot().error));
  go();
  await until(() => x.errors).toContain("shard_refused");
  expect([x.now().status, w.getSnapshot().status]).toEqual(["loading", "loading"]);
  await until(() => typeof answer).toBe("function");
  answer(jwt(user));
  await until(() => w.getSnapshot().value).toBe(`${user}'s page`);
  expect(told.filter(Boolean)).toEqual([]);
  x.c.close();
});

it("another source of the same user, who is kept out: every subscription says so, and none loads until the next try", async () => {
  const x = client(`room:of-${crypto.randomUUID()}`, jwt("eve"), PATIENT);
  await refused(x);
  let answer!: (t: string) => void;
  x.c.setAuth(() => new Promise<string>((ok) => (answer = ok)));
  const w = x.c.watchQuery(whose, { closed: ["later"] });
  w.subscribe(() => undefined);
  expect(w.getSnapshot().status).toBe("loading");
  await until(() => typeof answer).toBe("function");
  answer(jwt("eve"));
  await until(() => w.getSnapshot().error).toMatchObject({ code: "shard_refused" });
  expect(x.now().error).toMatchObject({ code: "shard_refused" });
  // And one that is made from then on.
  const last = x.c.watchQuery(whose, { closed: ["last"] });
  last.subscribe(() => undefined);
  expect(last.getSnapshot().error).toMatchObject({ code: "shard_refused" });
  x.c.close();
});

it("a tab that no leader takes opens its own socket, with its token", async () => {
  const user = crypto.randomUUID();
  const x = client(`room:of-${user}`, jwt(user), { multiTab: { ...shares(new FakeBrowser()), locks: { request: () => new Promise(() => undefined) } as never, clientIdTimeoutMs: 1, openTimeoutMs: 1 } });
  await until(() => x.now().value).toBe(`${user}'s page`);
  x.c.close();
});

it("the offer that a client makes is the one that the Worker reads: a JWT, and no token that is good for longer", () => {
  const read = (protocols: string[] | null) => upgradeOffer(new Headers(protocols ? { "sec-websocket-protocol": protocols.join(", ") } : {}));
  // What RFC 6455 lets a subprotocol be made of.
  for (const p of upgradeProtocols("a.b-c_d.e")) expect(p).toMatch(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/);
  expect(read(upgradeProtocols("a.b-c_d.e"))).toEqual({ token: "a.b-c_d.e" });
  for (const t of [null, "session.x+/y==%3D", "sess1on", "a.b.c, ember.token.d", "a.b.não"]) expect(upgradeProtocols(t)).toEqual(["ember"]);
  expect([read(["ember"]), read(["graphql-ws"]), read(null), read(["ember", "ember.token."])]).toEqual([{ token: null }, null, null, { token: null }]);
});

it("a visitor who is told to wait gets in at once when they sign in", async () => {
  const user = `shop-${crypto.randomUUID()}`;
  orgLimit.open = false;
  try {
    // (The Worker asks for 10 s, which is longer than the test waits.)
    const x = client(`room:${user}`, null);
    await until(() => x.errors).toEqual(["shard_rate_limited"]);
    x.c.setAuth(async () => jwt(user));
    await until(() => x.now().value).toBe(`${user}'s page`);
    expect(x.errors).toEqual(["shard_rate_limited"]);
    x.c.close();
  } finally {
    orgLimit.open = true;
  }
});

/** Told to wait 10 s, it waits 1 ms. */
class Hurried extends SelfWebSocket {
  constructor(url: string, protocols?: string[]) {
    super(url, protocols);
    let told: SelfWebSocket["onmessage"] = null;
    Object.defineProperty(this, "onmessage", { get: () => told, set: (f: NonNullable<typeof told>) => (told = (ev) => f({ data: String(ev.data).replace('"retryAfterMs":10000', '"retryAfterMs":1') })) });
  }
}

it.each(["alone", "in shared tabs"])("a visitor over the limit of organizationExists, %s, waits with no error on the screen, and gets in by itself", async (how) => {
  const org = `shop-${crypto.randomUUID()}`;
  orgsThere.add(org);
  orgLimit.open = false;
  try {
    const x = client(`room:${org}`, null, { WebSocket: Hurried, ...(how === "alone" ? {} : { multiTab: shares(new FakeBrowser()) }) });
    await until(() => x.errors.length).toBeGreaterThan(1);
    expect([x.now().status, new Set(x.errors), await exists(`room:${org}`)]).toEqual(["loading", new Set(["shard_rate_limited"]), false]);
    orgLimit.open = true;
    await until(() => x.now().value).toBe("nobody's page");
    x.c.close();
  } finally {
    orgLimit.open = true;
  }
});
