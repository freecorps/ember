// A session token whose answers hold for a while (#651, `EmberAuthHook.renews`), with the real client against the real
// Shard: the shard asks again by itself, and the client goes on with the same token as it does in every release.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmberClient, unsafeRef, type QuerySnapshot } from "../../src/index.ts";
import { SelfWebSocket } from "./socket.ts";
import { auth } from "./worker.ts";

const TTL = 1;
const list = unsafeRef("messages:list");
const send = unsafeRef("messages:send");
type Row = { author: string; body: string };

let client: EmberClient;
let shard: string;
const errors: string[] = [];
beforeEach(() => {
  shard = `org:it-${crypto.randomUUID()}`;
  errors.length = 0;
  SelfWebSocket.log = [];
  auth.sessions.set("sess:ann", { subject: "ann", ttl: TTL });
  vi.spyOn(console, "error").mockImplementation(() => {});
  client = new EmberClient({
    url: "http://ember",
    WebSocket: SelfWebSocket,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
    connectivity: null,
    defaultShard: shard,
    heartbeat: false,
    httpFirst: false,
    backoff: { initialMs: 5, maxMs: 50 },
    auth: () => "sess:ann",
    onError: (e) => errors.push(e.code),
  });
});
afterEach(() => {
  auth.down = false;
  auth.takes = 0;
  client.close();
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bodies = (rows: Row[] | undefined) => rows?.map((r) => `${r.author}:${r.body}`);
function watch() {
  const seen: Row[][] = [];
  client.subscribe(list, { channel: "c" }, {}, (s: QuerySnapshot<Row[]>) => s.value !== undefined && seen.push(s.value));
  return () => bodies(seen.at(-1));
}
const say = (body: string) => client.mutation(send, { channel: "c", body });
/** Every frame of a type on every socket, either way; several may have gone as one array. */
const frames = (t: string) => SelfWebSocket.log.flatMap((s) => [...s.received, ...s.sent].flat()).filter((m) => m.t === t);
type Inside = { tokenChecks: { limits: { insistMs: number; firstWaitMs: number } }; renewing: Map<string, unknown> };
const inside = <T>(f: (i: Inside, st: DurableObjectState) => T) => {
  const ns = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
  return runInDurableObject(ns.get(ns.idFromName(shard)), (i, st) => f(i as unknown as Inside, st));
};

it("the same token for longer than an answer about it holds: one socket, live values, every mutation, nothing told to the app", async () => {
  const last = watch();
  const said: string[] = [];
  for (const end = Date.now() + 3.5 * TTL * 1000; Date.now() < end; await sleep(100)) {
    said.push(`m${said.length}`);
    await say(said.at(-1)!);
  }
  await expect.poll(last).toEqual(said.map((b) => `ann:${b}`));
  // Silent for longer than one holds, then a commit by somebody else.
  await sleep(1.5 * TTL * 1000);
  await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer good:bob" }, body: JSON.stringify({ fn: "messages:send", args: { channel: "c", body: "hi" }, shard }) });
  await expect.poll(() => last()?.at(-1)).toBe("bob:hi");
  expect(SelfWebSocket.log).toHaveLength(1);
  expect([frames("authExpired"), frames("auth"), errors]).toEqual([[], [], []]);
});

it("no answer for longer than the shard waits: the app sees `waiting`, then its values and the mutation, once", async () => {
  const last = watch();
  await say("before");
  await expect.poll(last).toEqual(["ann:before"]);
  await inside((i) => void Object.assign(i.tokenChecks.limits, { insistMs: 300, firstWaitMs: 20 }));
  auth.down = true;
  await sleep(1.1 * TTL * 1000);
  const states = new Set<string>();
  const off = setInterval(() => states.add(client.connectionState().shards[shard]!), 1);
  let done = false;
  const sent = say("meanwhile").then(() => (done = true));
  await expect.poll(() => states.has("waiting")).toBe(true);
  expect(done).toBe(false);
  // Its values stay on the screen.
  expect(last()!.slice(0, 1)).toEqual(["ann:before"]);
  auth.down = false;
  await sent;
  clearInterval(off);
  await expect.poll(last).toEqual(["ann:before", "ann:meanwhile"]);
  // Never signed out: an outage says nothing of the session.
  expect(frames("authExpired")).toEqual([]);
  expect(errors.filter((c) => c !== "auth_unavailable")).toEqual([]);
});

it("the shard's object dies while a mutation waits for the answer: it is sent again and applied once", async () => {
  const last = watch();
  await say("before");
  await expect.poll(last).toEqual(["ann:before"]);
  auth.down = true;
  await sleep(1.1 * TTL * 1000);
  const sent = say("meanwhile");
  await expect.poll(() => inside((i) => i.renewing.size)).toBe(1);
  await inside((_i, st) => st.abort("test: the object dies")).catch(() => {});
  auth.down = false;
  await sent;
  await expect.poll(last).toEqual(["ann:before", "ann:meanwhile"]);
  expect(frames("mut").filter((m) => m.args.body === "meanwhile").length).toBeGreaterThan(1);
  expect(frames("authExpired")).toEqual([]);
});

// The client sends all its subscriptions behind `hello`, before `ready`: closed for them, it would come back with the same.
describe.each([
  ["1,100 subscriptions with 1 KB of arguments", 1_100, 1_000],
  ["3 with 400 KB", 3, 400_000],
])("%s, behind the check of a token", (_what, n, size) => {
  const watchAll = () => {
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) client.subscribe(list, { channel: String(i).padStart(size, "c") }, {}, (s: QuerySnapshot<Row[]>) => void (s.value !== undefined && seen.add(i)));
    return seen;
  };

  it("the first socket is the only one, and every one has its value", async () => {
    auth.takes = 100;
    const seen = watchAll();
    await expect.poll(() => seen.size, { timeout: 10_000 }).toBe(n);
    expect(SelfWebSocket.log).toHaveLength(1);
    expect(frames("ready")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("another user on the open socket, and all of them asked for anew behind it", async () => {
    const seen = watchAll();
    await expect.poll(() => seen.size, { timeout: 10_000 }).toBe(n);
    const before = SelfWebSocket.log.length;
    auth.takes = 100;
    seen.clear();
    client.setAuth(() => "good:bob");
    await expect.poll(() => seen.size, { timeout: 10_000 }).toBe(n);
    await say("as bob");
    // One socket more at most: a change of user may open its own.
    expect(SelfWebSocket.log.length - before).toBeLessThanOrEqual(1);
    expect(errors).toEqual([]);
  });
});
