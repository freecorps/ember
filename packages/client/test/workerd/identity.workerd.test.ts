// Who a call and a socket run as when the token source changes its mind, against the real Shard (`test/auth-sockets.test.ts`
// and `test/http-mutation.test.ts` have every case on the fake one).
import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EmberClient, memorySnapshotCache, mutateOverHttp, unsafeRef, watchAuth, type EmberClientOptions, type QuerySnapshot } from "../../src/index.ts";
import { SelfWebSocket } from "./socket.ts";
import { auth } from "./worker.ts";

const whoami = unsafeRef<"query">("auth:whoami");
const list = unsafeRef<"query">("messages:list");
const send = unsafeRef<"mutation">("messages:send");
/** A JWT the client can read; `bad`: refused by the server. */
const jwt = (sub: string, exp = 4_000_000_000, verdict: "good" | "bad" = "good") => `x.${btoa(JSON.stringify({ sub, exp }))}.${verdict}`;

let shard: string;
let clients: EmberClient[] = [];
beforeEach(() => {
  shard = `org:it-${crypto.randomUUID()}`;
  SelfWebSocket.log = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  for (const c of clients) c.close();
  clients = [];
  vi.restoreAllMocks();
});

function make(source: () => string | null, opts: Partial<EmberClientOptions> = {}) {
  const c = new EmberClient({
    url: "http://ember",
    WebSocket: SelfWebSocket,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
    connectivity: null,
    defaultShard: shard,
    heartbeat: false,
    httpFirst: false,
    backoff: { initialMs: 5, maxMs: 50 },
    auth: source,
    onError: () => {},
    ...opts,
  });
  clients.push(c);
  const status = () => watchAuth(c).getSnapshot().status;
  const who: unknown[] = [];
  const watch = (opts: { shard?: string } = {}) => c.subscribe(whoami, {}, opts, (s: QuerySnapshot<unknown>) => void who.push(s.status === "success" ? s.value : s.status));
  return { c, status, who, watch };
}
const authors = async () => {
  const { c } = make(() => jwt("reader"));
  return ((await c.query(list, { channel: "c" }, { transport: "http" })) as Array<{ author?: string }>).map((m) => m.author ?? null);
};
const say = { channel: "c", body: "x" };
const code = (p: Promise<unknown>) => p.then(() => "ran", (e: { code: string; outcome?: string }) => [e.code, e.outcome]);

it("mutateOverHttp: a sign-in on the next line, a source that fails, or one that answers for bob writes nothing", async () => {
  const a = make(() => jwt("ana"));
  await a.c.query(whoami, {});
  const p = code(mutateOverHttp(a.c, send, say));
  a.c.setAuth(() => jwt("bob"));
  expect(await p).toEqual(["identity_changed", "rejected"]);

  const failing = make(() => {
    throw new Error("offline");
  });
  expect(await code(mutateOverHttp(failing.c, send, say))).toEqual(["auth_failed", "rejected"]);

  let token = jwt("ana", Math.floor(Date.now() / 1000) + 10);
  const due = make(() => token);
  await due.c.query(whoami, {});
  token = jwt("bob");
  expect(await code(mutateOverHttp(due.c, send, say))).toEqual(["identity_changed", "rejected"]);
  expect(await authors()).toEqual([]);
  // As bob from here on.
  expect(await code(mutateOverHttp(due.c, send, say))).toBe("ran");
  expect(await authors()).toEqual(["bob"]);
});

it.each([["bob", "bob"], [null, null]])("a source that goes from ana to %s with no setAuth: the open socket follows, and nothing of ana's is kept for them", async (to, value) => {
  let token: string | null = jwt("ana");
  const cache = memorySnapshotCache();
  const set = vi.spyOn(cache, "set");
  const x = make(() => token, { snapshotCache: cache });
  x.watch();
  await expect.poll(() => x.who.at(-1)).toBe("ana");
  token = to && jwt(to);
  // Another shard's socket asks the source.
  x.watch({ shard: `org:other-${crypto.randomUUID()}` });
  await expect.poll(() => x.who.filter((w) => w === value).length).toBe(2);
  expect(x.status()).toBe(to ? "authenticated" : "unauthenticated");
  expect(x.who.slice(x.who.lastIndexOf("ana") + 1)).not.toContain("ana");
  for (const [id, , e] of set.mock.calls) expect([id.includes("ana"), e.value]).toEqual(e.value === "ana" ? [true, "ana"] : [false, value]);
  const [first] = SelfWebSocket.log;
  expect(first!.sent.flat().filter((m) => m.t === "auth")).toEqual([{ t: "auth", token }]);
  expect(SelfWebSocket.log).toHaveLength(2);
  if (to) {
    await x.c.mutation(send, say);
    expect(await authors()).toEqual(["bob"]);
  }
});

it("the same before the shard answered the hello of ana: one socket, and ana is never shown", async () => {
  let token = jwt("ana");
  const x = make(() => token);
  const out = SelfWebSocket.prototype.send;
  let renewed: Promise<void> | undefined;
  vi.spyOn(SelfWebSocket.prototype, "send").mockImplementation(function (this: SelfWebSocket, data) {
    out.call(this, data);
    if (renewed) return;
    // The hello just left: the source answers for bob now (a renewal does what a timer would).
    token = jwt("bob");
    renewed = (x.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
  });
  x.watch();
  await expect.poll(() => x.who.at(-1)).toBe("bob");
  expect(x.who).not.toContain("ana");
  expect([x.status(), SelfWebSocket.log.length]).toEqual(["authenticated", 1]);
  expect(SelfWebSocket.log[0]!.sent[0]).toMatchObject({ t: "hello", token: jwt("ana") });
});

it("a refused hello, then a newer token from another shard's socket: this one signs in, and the held mutation runs as its author", async () => {
  let token = jwt("ana", undefined, "bad");
  const x = make(() => token);
  x.watch();
  await expect.poll(() => [x.status(), x.who.at(-1)]).toEqual(["refused", null]);
  const held = code(x.c.mutation(send, say));
  token = jwt("ana");
  x.watch({ shard: `org:other-${crypto.randomUUID()}` });
  expect(await held).toBe("ran");
  await expect.poll(() => x.who.filter((w) => w === "ana").length).toBe(2);
  expect(x.status()).toBe("authenticated");
  expect(await authors()).toEqual(["ana"]);
  // One more socket for the one that was refused, and no other.
  expect(SelfWebSocket.log).toHaveLength(3);
});

it("a session token: the shard renews it with nothing of the client's; ended, the socket is refused until the source has another", async () => {
  const session = (name: string) => `sess:${name}-${shard}`;
  auth.sessions.set(session("ann"), { subject: "ann", ttl: 1 });
  auth.sessions.set(session("bea"), { subject: "bea", ttl: 60 });
  let token = session("ann");
  const x = make(() => token);
  const states: string[] = [];
  const w = watchAuth(x.c);
  w.subscribe(() => states.push(w.getSnapshot().status));
  x.c.subscribe(list, { channel: "c" }, {}, () => {});
  for (const end = Date.now() + 2500; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) await x.c.mutation(send, say);
  expect(states).toEqual(["authenticated"]);
  expect(SelfWebSocket.log.flatMap((s) => s.sent.flat()).filter((m) => m.t === "auth")).toEqual([]);
  // The session ends: the shard finds out at the next renewal.
  auth.sessions.delete(token);
  await expect.poll(async () => (void x.c.mutation(send, say).catch(() => {}), x.status())).toBe("refused");
  const n = (await authors()).length;
  token = session("bea");
  await (x.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
  expect(x.status()).toBe("authenticated");
  await x.c.mutation(send, { channel: "c", body: "bea's" });
  expect((await authors()).slice(n)).toContain("bea");
  expect(SelfWebSocket.log).toHaveLength(1);
});
