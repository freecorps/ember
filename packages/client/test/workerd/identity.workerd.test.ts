// Who a call and a socket run as when the token source changes its mind, against the real Shard (`test/auth-sockets.test.ts`
// and `test/http-mutation.test.ts` have every case on the fake one).
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmberClient, memorySnapshotCache, mutateOverHttp, unsafeRef, watchAuth, type EmberClientOptions, type QuerySnapshot } from "../../src/index.ts";
import { SelfWebSocket } from "./socket.ts";
import { auth } from "./worker.ts";

const whoami = unsafeRef<"query">("auth:whoami");
const list = unsafeRef<"query">("messages:list");
const send = unsafeRef<"mutation">("messages:send");
/** A JWT the client can read; `bad`: refused by the server. */
const jwt = (sub: string, exp = 4_000_000_000, verdict: "good" | "bad" = "good", more: { iat?: number; jti?: number; org?: string } = {}) => `x.${btoa(JSON.stringify({ sub, exp, ...more }))}.${verdict}`;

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
  expect(first!.sent.flat().filter((m) => m.t === "auth")).toEqual([...(token ? [{ t: "auth", token: null }] : []), { t: "auth", token }]);
  expect(SelfWebSocket.log).toHaveLength(2);
  if (to) {
    await x.c.mutation(send, say);
    expect(await authors()).toEqual(["bob"]);
  }
});

it.each(["a member already", "a member later"])("a query refused until ana signs in (%s): what she gets is kept as hers, and nobody signed out sees it", async (when) => {
  const [put, join] = [unsafeRef<"mutation">("shared:put"), unsafeRef<"mutation">("shared:join")];
  const gated = unsafeRef<"query">("shared:gated");
  const cache = memorySnapshotCache();
  const set = vi.spyOn(cache, "set");
  const admin = make(() => jwt("admin")).c;
  await admin.mutation(put, { room: "r", body: "for members" });
  if (when === "a member already") await admin.mutation(join, { room: "r", user: "ana" });
  const open = (source: () => string | null) => {
    const { c } = make(source, { snapshotCache: cache });
    const seen: unknown[] = [];
    c.subscribe(gated, { room: "r" }, {}, (s: QuerySnapshot<unknown>) => void seen.push(s.status === "success" ? (s.value as Array<{ body: string }>).map((n) => n.body) : s.status));
    return { c, seen };
  };
  const a = open(() => null);
  await expect.poll(() => a.seen.at(-1)).toBe("error");
  a.c.setAuth(() => jwt("ana"));
  if (when === "a member later") {
    // (Refused as herself too, and then let in by a commit.)
    await expect.poll(() => SelfWebSocket.log.some((l) => l.sent.flat().some((m) => m.t === "auth"))).toBe(true);
    await a.c.query(whoami, {});
    await admin.mutation(join, { room: "r", user: "ana" });
  }
  await expect.poll(() => a.seen.at(-1)).toEqual(["for members"]);
  a.c.close();
  expect(set.mock.calls.map(([id]) => id.includes("ana"))).not.toContain(false);
  // (By a `patch` alone it has nothing to resume with: not kept.)
  expect(set.mock.calls.length > 0).toBe(when === "a member already");
  const next = open(() => null);
  await expect.poll(() => next.seen.at(-1)).toBe("error");
  expect(next.seen.filter((x) => Array.isArray(x))).toEqual([]);
});

it.each([
  ["signed out, a session token, signed out", null, "good:carl", "carl", "nobody"],
  ["one person: an org, another org, back", jwt("ana", undefined, undefined, { org: "one" }), jwt("ana", undefined, undefined, { org: "two" }), "ana in two", "ana in one"],
])("a query refused them and then let them in (%s): the shard does not confirm theirs for whoever comes next", async (_, before, then, them, next) => {
  const page = unsafeRef<"query">("whose:page");
  for (const cached of [false, true]) {
    for (const drop of [false, true]) {
      SelfWebSocket.log = [];
      const at = { shard: `org:whose-${crypto.randomUUID()}` };
      const options = cached ? { snapshotCache: memorySnapshotCache() } : {};
      let token = before;
      const open = () => {
        const x = make(() => token, options);
        const seen: string[] = [];
        x.c.subscribe(page, { closed: [them] }, at, (s: QuerySnapshot<unknown>) => void seen.push(s.status === "success" ? `${s.source ?? "server"}: ${s.value}` : s.status));
        // (Another query, by which the client hears whom the socket runs as.)
        x.c.subscribe(whoami, {}, at, () => {});
        return { ...x, seen };
      };
      const x = open();
      await expect.poll(() => x.seen.at(-1)).toBe(`server: ${next}'s page`);
      token = then;
      await (x.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
      await expect.poll(() => x.seen.at(-1)).toBe("error");
      await make(() => jwt("admin")).c.mutation(unsafeRef<"mutation">("shared:put"), { room: them, body: "come in" }, at);
      await expect.poll(() => x.seen.at(-1)).toBe(`server: ${them}'s page`);
      token = before;
      if (drop) SelfWebSocket.log[0]!.drop();
      else await (x.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
      await expect.poll(() => x.seen.at(-1)).toBe(`server: ${next}'s page`);
      x.c.close();
      const y = open();
      await expect.poll(() => y.seen.at(-1)).toBe(`server: ${next}'s page`);
      expect(y.seen.filter((s) => s.startsWith("server"))).toEqual([`server: ${next}'s page`]);
    }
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
  // On the socket that was refused.
  expect(SelfWebSocket.log).toHaveLength(2);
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

const revoke = (subject: string) => {
  const ns = (env as unknown as { SHARD: DurableObjectNamespace<import("@freecorps/ember-runtime").Shard> }).SHARD;
  return ns.get(ns.idFromName(shard)).revokeSockets(shard, { subject });
};
const OLD = { iat: Math.floor(Date.now() / 1000) - 60 };

describe.each(["setAuth", "the source"])("ana, then bob by %s, whose token is refused", (how) => {
  it.each([
    ["plain", null],
    ["revoked", "bob"],
    ["revoked, then plain", null],
  ])("%s: nothing of ana's is shown, cached or written as bob's", async (refusal, end) => {
    if (refusal !== "plain") await revoke("bob");
    const bobs = jwt("bob", undefined, refusal === "plain" ? "bad" : "good", OLD);
    const fresh = jwt("bob", undefined, end ? "good" : "bad", { iat: Math.floor(Date.now() / 1000) + 5, jti: 2 });
    let token = jwt("ana");
    const source = (o?: { fresh?: boolean }) => (o?.fresh ? fresh : token);
    const cache = memorySnapshotCache();
    const set = vi.spyOn(cache, "set");
    const x = make(source as () => string, { snapshotCache: cache });
    x.watch();
    await expect.poll(() => x.who.at(-1)).toBe("ana");
    token = bobs;
    if (how === "setAuth") x.c.setAuth(source);
    else await (x.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
    // In the same turn, and once the shard has refused the first token.
    const writes = [code(x.c.mutation(send, say))];
    await new Promise((r) => setTimeout(r, 30));
    writes.push(code(x.c.mutation(send, say)));
    await expect.poll(() => [x.status(), x.who.at(-1)]).toEqual([end ? "authenticated" : "refused", end]);
    if (end) expect(await Promise.all(writes)).toEqual(["ran", "ran"]);
    else await new Promise((r) => setTimeout(r, 50));
    expect(await authors()).toEqual(end ? ["bob", "bob"] : []);
    expect(x.who.slice(x.who.lastIndexOf("ana") + 1)).toEqual(["loading", end]);
    for (const [id, , e] of set.mock.calls) expect(id).toBe(e.value === null ? "anon" : `u\u0000\u0000${String(e.value)}`);
    expect(SelfWebSocket.log).toHaveLength(1);
  });
});

it("no subscription: a write that follows a sign-in on the open socket waits for the shard's word, and runs as bob", async () => {
  const x = make(() => jwt("ana"));
  await x.c.mutation(send, say);
  x.c.setAuth(() => jwt("bob"));
  await x.c.mutation(send, say);
  expect(await authors()).toEqual(["ana", "bob"]);
  expect(SelfWebSocket.log[0]!.sent.flat().map((m) => m.t).filter((t) => t !== "ack")).toEqual(["hello", "mut", "sub", "auth", "auth", "sub", "mut"]);
  expect(SelfWebSocket.log).toHaveLength(1);
});

it("session tokens: a write of ann's is not sent again, over HTTP or on the socket, with the next session's token", async () => {
  const session = (name: string) => `sess:${name}-${shard}`;
  for (const name of ["ann", "bea"]) auth.sessions.set(session(name), { subject: name, ttl: 60 });
  let token = session("ann");
  const x = make(() => token);
  await x.c.query(whoami, {});
  auth.sessions.delete(session("ann"));
  token = session("bea");
  expect(await code(mutateOverHttp(x.c, send, say))).toEqual(["unauthenticated", "rejected"]);
  expect(await authors()).toEqual([]);

  // Refused on the socket, with nothing newer: what was called then is not the next one's either.
  token = session("ann");
  const y = make(() => token);
  y.watch();
  await expect.poll(() => y.status()).toBe("refused");
  const held = code(y.c.mutation(send, say));
  token = session("bea");
  await (y.c as unknown as { reauthAll(): Promise<void> }).reauthAll();
  expect(await held).toEqual(["identity_changed", "rejected"]);
  expect(await authors()).toEqual([]);
  await y.c.mutation(send, say);
  expect(await authors()).toEqual(["bea"]);
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<string>(() => {});
type Source = () => string;

describe.each(["bob", null])("ana is revoked and her source is slow; then the app signs in %s", (to) => {
  it("her fresh token goes on no socket: nothing of hers is shown, answered or cached after it", async () => {
    const cache = memorySnapshotCache();
    const set = vi.spyOn(cache, "set");
    const x = make((async (o?: { fresh?: boolean }) => (o?.fresh ? (await pause(40), jwt("ana", undefined, "good", { iat: Math.floor(Date.now() / 1000) + 5, jti: 2 })) : jwt("ana", undefined, "good", OLD))) as unknown as Source, { snapshotCache: cache });
    x.watch();
    await expect.poll(() => x.who.at(-1)).toBe("ana");
    await revoke("ana");
    await expect.poll(() => watchAuth(x.c).getSnapshot().refreshing).toBe(true);
    const [shown, cached] = [x.who.length, set.mock.calls.length];
    x.c.setAuth(to ? () => jwt(to) : undefined);
    // (The socket would answer it as who it runs as.)
    expect(await x.c.query(whoami, {})).toBe(to);
    await x.c.mutation(send, say);
    expect(watchAuth(x.c).getSnapshot()).toEqual({ status: to ? "authenticated" : "unauthenticated", refreshing: false });
    await pause(80);
    expect(x.who.slice(shown)).not.toContain("ana");
    expect(x.who.at(-1)).toBe(to);
    for (const [, , e] of set.mock.calls.slice(cached)) expect(e.value).toBe(to);
    expect(SelfWebSocket.log[0]!.sent.flat().filter((m) => m.t === "auth" && String(m.token).startsWith("x.") && atob(m.token.split(".")[1]).includes("ana"))).toEqual([]);
    expect(await authors()).toEqual([to]);
  });
});

it.each([["on ana's socket", true], ["before anyone signed in", false]])("a write called while bob's source is silent, %s, is not carol's", async (_, ana) => {
  const x = make((ana ? () => jwt("ana") : never) as Source);
  if (ana) await x.c.mutation(send, say);
  if (ana) x.c.setAuth(never);
  const bobs = code(x.c.mutation(send, say));
  await pause(20);
  x.c.setAuth(() => jwt("carol"));
  expect(await bobs).toEqual(["identity_changed", "rejected"]);
  await x.c.mutation(send, say);
  expect(await authors()).toEqual([...(ana ? ["ana"] : []), "carol"]);
});

it("session tokens: what subscribes, or asks once, while the next user's source is pending never gets the user before", async () => {
  const session = (name: string) => `sess:${name}-${shard}`;
  for (const name of ["ann", "bea"]) auth.sessions.set(session(name), { subject: name, ttl: 60 });
  const x = make(() => session("ann"));
  // (On a socket that runs as ann.)
  await x.c.mutation(send, say);
  x.c.setAuth((() => pause(40).then(() => session("bea"))) as unknown as Source);
  x.watch();
  expect(await x.c.query(whoami, {})).toBe("bea");
  await expect.poll(() => x.who.at(-1)).toBe("bea");
  expect(x.who).not.toContain("ann");
  expect(SelfWebSocket.log).toHaveLength(1);
});

it("a write that ran signed out, its answer lost, does not run again as who signs in", async () => {
  const x = make(() => null);
  await x.c.mutation(send, say);
  SelfWebSocket.log[0]!.onmessage = () => {};
  const lost = code(x.c.mutation(send, say));
  await expect.poll(async () => (await authors()).length).toBe(2);
  const [first] = SelfWebSocket.log;
  x.c.setAuth(() => jwt("bob"));
  first!.drop();
  expect(await lost).toEqual(["identity_changed", "unknown"]);
  await x.c.mutation(send, say);
  expect(await authors()).toEqual([null, null, "bob"]);
});
