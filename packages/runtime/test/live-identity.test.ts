// #651 on a socket: a `sensitive` mutation runs with the identity that the check of now gave, so all that is held against
// an identity is held against that one; and a token that cannot be checked says nothing about who sent it.
import { runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { defineSchema, defineTable, mutation, query, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import type { Identity } from "../src/engine-types.ts";
import type { ClientMessage, ServerMessage } from "../src/protocol.ts";
import { connect as dial, hello, is, shardStub, sleep, SOON, type Client } from "./helpers.ts";
import { config } from "./worker.ts";

/** What a token gives by itself, and what its session gives when asked. */
interface Session {
  token: Identity;
  live: Identity;
}
const sessions = new Map<string, Session>();
let down = false;
let gate: Promise<unknown> | null = null;
let looking = 0;
/** The hook checks no more tokens of this client for so many seconds (#674); -1: it throws a 429 of somebody else, which does not say how long. */
let held = 0;
/** What it throws says that it is not to be logged, nor told to `onError` (#428). */
let unreported = false;
/** The addresses that it was told. */
let clients: unknown[] = [];
/** What the app does right after an answer. */
let after: (() => void) | null = null;
const verify = async (token: string, o?: { sensitive?: boolean; client?: string }): Promise<Identity | null> => {
  clients.push(o?.client);
  if (held) throw Object.assign(new Error("injected: too many"), { status: 429, ...(held > 0 ? { retryAfter: held } : {}) });
  if (unreported) throw Object.assign(new Error("injected: a made-up kid"), { unreported });
  if (down) throw new Error("injected: ember.claims failed");
  const s = sessions.get(token);
  if (!o?.sensitive) return s?.token ?? null;
  looking++;
  await gate;
  setTimeout(() => after?.(), 0);
  return s?.live ?? null;
};

type Ctx = { auth: { getUserIdentity(): Identity | null }; db: { insert(t: string, d: unknown): unknown; query(t: string): { collect(): Array<{ who: string }> } } };
const tier = (ctx: unknown) => {
  const i = (ctx as Ctx).auth.getUserIdentity();
  return i && `${i.subject}:${String(i.claims?.tier)}`;
};
const write = (ctx: unknown) => {
  const who = tier(ctx);
  (ctx as Ctx).db.insert("wrote", { who: String(who) });
  return who;
};
const functions = {
  app: {
    who: query({ handler: (ctx) => tier(ctx) }),
    write: mutation({ handler: (ctx) => write(ctx) }),
    pay: mutation({ sensitive: true, handler: (ctx) => write(ctx) }),
  },
};
const wrote = async (shard: string) => (await shardStub(shard).inspect(), await SELF.fetch("http://ember/api/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:all", args: {}, shard }) })).json() as Promise<{ value: string[] }>;

beforeAll(() => {
  const { crons: _c, triggers: _t, app: _a, ...base } = config;
  setEmberConfig({
    ...base,
    schema: defineSchema({ tables: { wrote: defineTable({ who: v.string() }) } }),
    functions: { app: { ...functions.app, all: query({ handler: (ctx) => (ctx as unknown as Ctx).db.query("wrote").collect().map((x) => x.who) }) } },
    auth: { verify },
  } as never);
  // The Worker's checks (HTTP, the upgrade) go by its own config.
  vi.spyOn(config.auth!, "verify").mockImplementation(verify);
});
afterAll(() => {
  vi.restoreAllMocks();
  setEmberConfig(config);
});
const logged = vi.spyOn(console, "error").mockImplementation(() => {});
beforeEach(() => void (logged.mockClear(), ([down, gate, looking, after, held, unreported, clients] = [false, null, 0, null, 0, false, []])));

let n = 0;
const newShard = () => `live:${++n}`;
const who = (t: string, subject = "ann"): Identity => ({ subject, claims: { tier: t } });
const session = (token: Identity, live = token) => (sessions.set(`t${++n}`, { token, live }), `t${n}`);
async function open(shard: string, token?: string) {
  const c = await dial(shard);
  await hello(c, crypto.randomUUID(), token);
  return c;
}
async function mutate(c: Client, fn: string) {
  const mid = `m${++n}`;
  c.send({ t: "mut", mid, fn, args: {} } as ClientMessage);
  const r = await c.waitFor<Extract<ServerMessage, { t: "mres" }>>(is("mres", (m) => m.mid === mid));
  return r.ok ? r.value : r.error;
}
const http = async (fn: string, shard: string, token: string) => {
  const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fn, args: {}, shard }) });
  return ((await res.json()) as { error: unknown }).error;
};
const REVOKED = { code: "unauthenticated", message: "access revoked: sign in again", revoked: true };

it("a revocation by a claim that only the live identity has: refused, as over HTTP", async () => {
  const shard = newShard();
  const token = session(who("silver"), who("gold"));
  const c = await open(shard, token);
  expect(await mutate(c, "app:pay")).toBe("ann:gold");
  expect(await shardStub(shard).revokeSockets(shard, { claim: "tier", value: "gold" })).toEqual({ sockets: 0 });
  expect(await mutate(c, "app:pay")).toEqual(REVOKED);
  // The Worker knows no `sensitive` function of this file: a token that gives the claim by itself.
  expect(await http("app:pay", shard, session(who("gold")))).toEqual(REVOKED);
  // Its own identity is not revoked.
  expect(await mutate(c, "app:write")).toBe("ann:silver");
  expect((await wrote(shard)).value).toEqual(["ann:gold", "ann:silver"]);
  c.close();
});

for (const [what, match] of [["the live identity", { claim: "tier", value: "gold" }], ["the socket's own", { claim: "tier", value: "silver" }]] as const) {
  it(`a revocation of ${what} while its session is looked up, not remembered: refused`, async () => {
    const shard = newShard();
    const c = await open(shard, session(who("silver"), who("gold")));
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const answer = mutate(c, "app:pay");
    while (!looking) await sleep(5);
    await shardStub(shard).revokeSockets(shard, match, { forMs: 0 });
    release();
    expect(await answer).toEqual(REVOKED);
    expect((await wrote(shard)).value).toEqual([]);
    c.close();
  });
}

it("a session that now is another user's: not this socket's, and nothing runs", async () => {
  const shard = newShard();
  const c = await open(shard, session(who("gold"), who("gold", "eve")));
  expect(await mutate(c, "app:pay")).toEqual({ code: "unauthenticated", message: "the session is no longer valid" });
  expect((await wrote(shard)).value).toEqual([]);
  c.close();
});

it("the identity is a copy: what the app's hook does with its own later changes nothing", async () => {
  const shard = newShard();
  const live = who("gold");
  const c = await open(shard, session(who("silver"), live));
  // Between the check and the group commit that the mutation waits for (`groupCommit.windowMs`).
  after = () => void (live.claims!.tier = "changed");
  expect(await mutate(c, "app:pay")).toBe("ann:gold");
  expect(live.claims!.tier).toBe("changed");
  c.close();
});

for (const frame of ["hello", "auth"] as const) {
  it(`a token in \`${frame}\` that cannot be checked: told so and closed with 1013, never as nobody nor as an invalid token`, async () => {
    const shard = newShard();
    const c = await dial(shard);
    if (frame === "auth") await hello(c, "c1", session(who("gold")));
    down = true;
    const code = new Promise<number>((r) => c.ws.addEventListener("close", (e) => r(e.code)));
    const token = session(who("silver"));
    c.send((frame === "hello" ? { t: "hello", clientId: "c1", protocol: 1, token } : { t: "auth", token }) as ClientMessage);
    // Sent before the answer came: it may not run as nobody, nor as the identity before.
    c.send({ t: "mut", mid: "m", fn: "app:write", args: {} } as ClientMessage);
    expect(await code).toBe(1013);
    expect(c.frames).toEqual([{ t: "err", code: "auth_unavailable", message: "the token could not be checked: retry" }]);
    expect((await wrote(shard)).value).toEqual([]);
    expect(logged.mock.calls.flat().join()).toMatch(/auth_unavailable: injected: ember\.claims failed/);
    expect(logged.mock.calls.flat().join()).not.toContain(token);
  });
}

it("a hook that holds a client's tokens back: 429 with `Retry-After` over HTTP and at the upgrade, no 401, no log and no `onError`", async () => {
  const shard = newShard();
  const token = session(who("gold"));
  const reports: unknown[] = [];
  const app = config.app;
  config.app = { ...app, onError: (r: unknown) => void reports.push(r) } as never;
  held = 41;
  const post = (path: string, body: object) =>
    SELF.fetch(`http://ember${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.7" }, body: JSON.stringify({ shard, ...body }) });
  try {
    const call = { fn: "app:write", args: {} };
    const answers = [
      ...(await Promise.all(["query", "mutation", "action"].map((k) => post(`/api/${k}`, call)))),
      await post("/api/query/batch", { queries: [call] }),
      await SELF.fetch(`http://ember/ws?shard=${shard}&token=${token}`, { headers: { Upgrade: "websocket", "cf-connecting-ip": "203.0.113.7" } }),
    ];
    for (const r of answers) {
      expect([r.status, r.headers.get("retry-after"), r.headers.get("cache-control")]).toEqual([429, "41", "no-store"]);
      expect(await r.json()).toMatchObject({ ok: false, error: { code: "auth_unavailable" } });
    }
    expect(clients).toEqual(answers.map(() => "203.0.113.7"));
    // A route of the app's own: a webhook's bearer may be a secret that no hook knows, so its address is not told.
    clients = [];
    await SELF.fetch("http://ember/tally/hit", { method: "POST", headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.7" } });
    expect(clients).toEqual([undefined]);
    expect([reports, logged.mock.calls]).toEqual([[], []]);
    // A 429 that the hook's own HTTP client threw: the token could not be checked, which is logged and told as any other failure.
    held = -1;
    const r = await post("/api/query", call);
    expect([r.status, r.headers.get("retry-after")]).toEqual([503, "1"]);
    expect([reports.length, logged.mock.calls.length]).toEqual([1, 1]);
  } finally {
    if (app) config.app = app;
    else delete config.app;
  }
});

it("a hook that could not check a token for what anyone can send (`unreported`, #428): 503 and 1013 as any other, no log and no `onError`", async () => {
  const shard = newShard();
  const reports: unknown[] = [];
  const app = config.app;
  config.app = { ...app, onError: (r: unknown) => void reports.push(r) } as never;
  try {
    const c = await dial(shard);
    await hello(c, "c1", session(who("gold")));
    unreported = true;
    const r = await SELF.fetch("http://ember/api/query", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer x" }, body: JSON.stringify({ shard, fn: "app:write", args: {} }) });
    expect([r.status, r.headers.get("retry-after")]).toEqual([503, "1"]);
    expect(await r.json()).toMatchObject({ ok: false, error: { code: "auth_unavailable" } });
    c.send({ t: "mut", mid: "m1", fn: "app:pay", args: {} } as ClientMessage);
    await vi.waitFor(() => expect(c.frames.find((f) => f.t === "mres")).toMatchObject({ mid: "m1", ok: false, error: { code: "auth_unavailable" } }), SOON);
    const code = new Promise<number>((done) => c.ws.addEventListener("close", (e) => done(e.code)));
    c.send({ t: "auth", token: "x" } as ClientMessage);
    expect(await code).toBe(1013);
    expect([reports, logged.mock.calls]).toEqual([[], []]);
  } finally {
    if (app) config.app = app;
    else delete config.app;
  }
});

for (const frame of ["hello", "auth"] as const) {
  it(`a hook that holds a client's tokens back, for one in \`${frame}\`: closed with 1013 as one that cannot be checked, by the address of the upgrade`, async () => {
    const shard = newShard();
    const c = await dial(shard, { headers: { "cf-connecting-ip": "2001:db8::7" } });
    if (frame === "auth") await hello(c, "c1", session(who("gold")));
    held = 41;
    const code = new Promise<number>((r) => c.ws.addEventListener("close", (e) => r(e.code)));
    c.send((frame === "hello" ? { t: "hello", clientId: "c1", protocol: 1, token: "x" } : { t: "auth", token: "x" }) as ClientMessage);
    expect(await code).toBe(1013);
    expect(c.frames.at(-1)).toEqual({ t: "err", code: "auth_unavailable", message: "the token could not be checked: retry" });
    expect(clients).toEqual(Array(frame === "auth" ? 2 : 1).fill("2001:db8::7"));
    expect(logged.mock.calls).toEqual([]);
  });
}

it("a signed-in call from outside a socket waits for the pull check too, and a revocation meanwhile is held against it", async () => {
  const shard = `org:${crypto.randomUUID()}`;
  const who = (subject: string): Identity => ({ subject, claims: { tier: "gold" } });
  let open!: () => void;
  const closed = new Promise<void>((r) => (open = r));
  await runInDurableObject(shardStub(shard), async (i) => {
    type Inside = { pullGate(): Promise<void> | null; mutation(shard: string, fn: string, args: unknown, id: Identity): Promise<unknown>; revokeSockets(shard: string, m: object, o: object): Promise<unknown> };
    const s = i as unknown as Inside;
    s.pullGate = () => closed;
    const said: string[] = [];
    const calls = ["ann", "bob"].map((name) => s.mutation(shard, "app:write", {}, who(name)).finally(() => said.push(name)));
    await sleep(20);
    expect(said).toEqual([]);
    await s.revokeSockets(shard, { claim: "sub", value: "nobody" }, { forMs: 0 });
    await s.revokeSockets(shard, { subject: "ann" }, { forMs: 0 });
    open();
    expect(await Promise.all(calls)).toMatchObject([{ ok: false, error: { code: "unauthenticated", revoked: true } }, { ok: true, value: "bob:gold" }]);
    s.pullGate = () => null;
  });
  expect((await wrote(shard)).value).toEqual(["bob:gold"]);
});
