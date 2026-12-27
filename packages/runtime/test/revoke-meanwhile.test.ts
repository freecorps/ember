// A revocation (`Shard.revokeSockets`) that comes while a token is being checked, for a `hello`, an `auth` or an upgrade:
// an answer from before it opens nothing. And how long one is remembered: as long as a token of the app's lives.
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineSchema, defineTable, mutation, v } from "@freecorps/ember-server";
import { setEmberConfig, type EmberAuthHook, type EmberAuthVerifyOptions } from "../src/config.ts";
import type { Identity } from "../src/engine-types.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { revokeMsOf, type Shard } from "../src/shard.ts";
import { connect, hello, is, shardStub, SOON, type Client } from "./helpers.ts";
import { config } from "./worker.ts";

/** What each question about a token is answered, in order (the last one from then on). A function runs after the answer is decided, before it is given. */
type Answer = { says: Identity | null | "throws" | "never"; then?: () => Promise<unknown> };
let answers: Answer[] = [];
let asked: Array<EmberAuthVerifyOptions | undefined> = [];
const verify = async (_token: string, o?: EmberAuthVerifyOptions): Promise<Identity | null> => {
  const a = answers[Math.min(asked.push(o), answers.length) - 1]!;
  await a.then?.();
  if (a.says === "throws") throw new Error("injected: the Auth object cannot be reached");
  if (a.says === "never") await new Promise((r) => setTimeout(r, 60_000));
  return a.says as Identity | null;
};
const hook: Pick<EmberAuthHook, "verify" | "tokenTtl"> = { verify };
const real = config.auth!.verify;

beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  setEmberConfig({
    ...base,
    schema: defineSchema({ tables: { wrote: defineTable({ who: v.string() }) } }),
    functions: { app: { write: mutation({ args: {}, handler: (ctx) => {
      const who = ctx.auth.getUserIdentity()?.subject ?? null;
      (ctx.db as unknown as { insert(t: string, d: unknown): unknown }).insert("wrote", { who: who ?? "nobody" });
      return who;
    } }) } },
    auth: hook,
  } as never);
  config.auth!.verify = verify; // The Worker's, for an upgrade: it holds this object.
});
afterAll(() => {
  config.auth!.verify = real;
  setEmberConfig(config);
});
const logged = vi.spyOn(console, "error").mockImplementation(() => {});
beforeEach(() => {
  asked = [];
  delete hook.tokenTtl;
});
afterEach(() => void logged.mockClear());

let n = 0;
const newShard = () => `meanwhile:${++n}`;
const nowS = () => Math.floor(Date.now() / 1000);
const WEEK = 7 * 86_400;
/** As `@freecorps/ember-auth` says it of a session token: no `iat`. */
const eve = (claims: Record<string, unknown> = { sid: "s1" }): Identity => ({ subject: "eve", exp: nowS() + WEEK, claims });
const SESSION = "opaque-session-token";
const part = (x: object) => btoa(JSON.stringify(x)).replaceAll("=", "");
const JWT = `${part({ alg: "none" })}.${part({ sub: "eve" })}.c2ln`;
type Match = { subject: string } | { claim: string; value: string };
const revoke = (shard: string, match: Match = { subject: "eve" }, opts?: { forMs?: number }) => (shardStub(shard) as unknown as Shard).revokeSockets(shard, match, opts);
/** Questions after the first: of the live session, by whose token it was, no use of an API key, and for the same client. */
const AGAIN = expect.objectContaining({ client: "203.0.113.7", sensitive: true, renewal: { subject: "eve", sid: "s1", used: false } });

async function writes(c: Client): Promise<unknown> {
  const mid = `m${++n}`;
  c.send({ t: "mut", mid, fn: "app:write", args: {} } as never);
  const r = await c.waitFor<Extract<ServerMessage, { t: "mres" }>>(is("mres", (m) => m.mid === mid));
  return r.ok ? r.value : r.error.code;
}
const wrote = (shard: string) => runInDurableObject(shardStub(shard), (_i: Shard, st) => st.storage.sql.exec("SELECT who FROM wrote").toArray().map((x) => x.who));
const sockets = (shard: string) => runInDurableObject(shardStub(shard), (_i: Shard, st) => st.getWebSockets().length);

type Outcome = { refused: ServerMessage | number } | { client: Client } | { closed: number };
/** The client's address, as Cloudflare gives it. */
const from = { "cf-connecting-ip": "203.0.113.7" };
/** Shows `token` each of the three ways, as `hello`, `auth` or the upgrade itself. */
const ways: Record<string, (shard: string, token: string) => Promise<Outcome>> = {
  async hello(shard, token) {
    return shown(await connect(shard, { headers: from }), { t: "hello", clientId: "c1", protocol: 1, token });
  },
  async auth(shard, token) {
    const c = await connect(shard, { headers: from });
    await hello(c, "c1");
    return shown(c, { t: "auth", token });
  },
  async upgrade(shard, token) {
    const r = await SELF.fetch(`http://ember/ws?shard=${shard}&token=${token}`, { headers: { ...from, Upgrade: "websocket" } });
    if (!r.webSocket) return { refused: r.status };
    const c = await adopt(r.webSocket);
    await hello(c, "c1");
    return { client: c };
  },
};
/** A `Client` over a socket that is open already. */
async function adopt(ws: WebSocket): Promise<Client> {
  ws.accept();
  const frames: ServerMessage[] = [];
  ws.addEventListener("message", (e) => void frames.push(JSON.parse(e.data as string) as ServerMessage));
  return {
    ws, frames, raw: [], batches: [], wire: [],
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor: (async (pred: (m: ServerMessage) => boolean) => {
      await vi.waitFor(() => { if (!frames.some(pred)) throw new Error(`no such frame: ${JSON.stringify(frames)}`); }, SOON);
      return frames.splice(frames.findIndex(pred), 1)[0]!;
    }) as Client["waitFor"],
    close: () => ws.close(1000, "done"),
  };
}
async function shown(c: Client, frame: object): Promise<Outcome> {
  let closed: number | null = null;
  c.ws.addEventListener("close", (e) => void (closed = e.code));
  c.send(frame as never);
  c.send({ t: "q", qid: "after", fn: "app:none", args: {} } as never); // Frames are answered in order: past it, the token was decided.
  await vi.waitFor(() => { if (closed === null && !c.frames.some(is("qres"))) throw new Error("not decided yet"); }, SOON);
  if (closed !== null) return { closed };
  const err = c.frames.find(is("err"));
  return err ? { refused: err } : { client: c };
}
const refusal = (way: string) => (way === "upgrade" ? { refused: 401 } : { refused: { t: "err", code: "unauthenticated", message: "invalid token", revoked: true } });
const unavailable = (way: string) => (way === "upgrade" ? { refused: 503 } : { closed: 1013 });
/** What came of it: `eve` and nobody else writes on a socket that was let in. */
async function letIn(out: Outcome) {
  expect(Object.keys(out)).toEqual(["client"]);
  const { client } = out as { client: Client };
  expect(await writes(client)).toBe("eve");
  client.close();
}

describe.each(["hello", "auth", "upgrade"])("a revocation while the token of %s is checked", (way) => {
  const show = (shard: string, token = SESSION) => ways[way]!(shard, token);

  for (const opts of [undefined, { forMs: 0 }]) {
    const how = opts ? "forMs: 0" : "remembered";
    it(`a session that ended: refused, and nothing ran as its user (${how})`, async () => {
      const shard = newShard();
      answers = [{ says: eve(), then: () => revoke(shard, undefined, opts).then((r) => expect(r).toEqual({ sockets: 0 })) }, { says: null }];
      const out = await show(shard);
      expect(out).toEqual(refusal(way));
      expect(asked).toEqual([expect.not.objectContaining({ sensitive: true }), AGAIN]);
      expect(await wrote(shard)).toEqual([]);
      if (way === "upgrade") expect(await sockets(shard)).toBe(0);
    });

    it(`a session that is there still, or a new one: let in, on the second answer (${how})`, async () => {
      const shard = newShard();
      answers = [{ says: eve(), then: () => revoke(shard, undefined, opts) }, { says: eve() }];
      await letIn(await show(shard));
      expect(asked).toEqual([expect.anything(), AGAIN]);
    });
  }

  it("by a claim, not remembered: asked again, and a claim that is gone by then refuses nothing", async () => {
    const shard = newShard();
    answers = [{ says: eve({ sid: "s1", org: "o1" }), then: () => revoke(shard, { claim: "org", value: "o1" }, { forMs: 0 }) }, { says: eve() }];
    await letIn(await show(shard));
    expect(asked.length).toBe(2);
  });

  it("by a claim that only the second answer has: refused", async () => {
    const shard = newShard();
    answers = [{ says: eve(), then: () => Promise.all([revoke(shard), revoke(shard, { claim: "org", value: "o1" })]) }, { says: eve({ sid: "s1", org: "o1" }) }];
    expect(await show(shard)).toEqual(refusal(way));
    expect(asked.length).toBe(2);
  });

  it("one more while it is asked again: asked once more, then let in", async () => {
    const shard = newShard();
    answers = [{ says: eve(), then: () => revoke(shard) }, { says: eve(), then: () => revoke(shard) }, { says: eve() }];
    await letIn(await show(shard));
    expect(asked.length).toBe(3);
  });

  it("one at every question: refused in the end", async () => {
    const shard = newShard();
    answers = [{ says: eve(), then: () => revoke(shard) }];
    expect(await show(shard)).toEqual(refusal(way));
    expect(asked.length).toBe(3);
  });

  it("no answer to the second question, a throw or none in time: no access, and not taken for a session that ended", async () => {
    for (const says of ["throws", "never"] as const) {
      const shard = newShard();
      asked = [];
      await runInDurableObject(shardStub(shard), (i: Shard) => void ((i as unknown as { tokenChecks: { limits: { attemptMs: number } } }).tokenChecks.limits.attemptMs = 100));
      answers = [{ says: eve(), then: () => revoke(shard) }, { says }];
      expect(await show(shard)).toEqual(unavailable(way));
      expect(asked.length).toBe(2);
      expect(await wrote(shard)).toEqual([]);
    }
  });

  for (const [what, token, iat] of [["a JWT that says when it was issued", JWT, true], ["a JWT that does not", JWT, false], ["another token that does", SESSION, true]] as const) {
    for (const opts of [undefined, { forMs: 0 }]) {
      // An upgrade's token was checked by the Worker, which nobody told: with nothing remembered, what says when it was issued comes in by it.
      const comesIn = way === "upgrade" && iat && opts !== undefined;
      it(`${what} is asked about once, and ${comesIn ? "let in" : "refused"} (${opts ? "forMs: 0" : "remembered"})`, async () => {
        const shard = newShard();
        answers = [{ says: { ...eve(), ...(iat ? { iat: nowS() - 60 } : {}) }, then: () => revoke(shard, undefined, opts) }];
        const out = await show(shard, token);
        if (comesIn) await letIn(out);
        else expect(out).toEqual(refusal(way));
        expect(asked.length).toBe(1);
      });
    }
  }

  it("a JWT that does not say when it was issued is refused while a revocation of its user is remembered, and no longer", async () => {
    const shard = newShard();
    answers = [{ says: eve() }];
    await revoke(shard);
    expect(await show(shard, JWT)).toEqual(refusal(way));
    expect(asked.length).toBe(1);
    await revoke(shard, undefined, { forMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    await letIn(await show(shard, JWT));
  });

  it("nothing is asked twice without a revocation, nor for another user's", async () => {
    const shard = newShard();
    answers = [{ says: eve() }];
    await letIn(await show(shard));
    expect(asked.length).toBe(1);
    answers = [{ says: eve(), then: () => Promise.all([revoke(shard, { subject: "ann" }), revoke(shard, { claim: "sid", value: "s2" }, { forMs: 0 })]) }];
    asked = [];
    await letIn(await show(shard));
    expect(asked.length).toBe(1);
  });

  it("one remembered from before: the live session decides, not a copy of it that the first answer came from", async () => {
    const shard = newShard();
    await revoke(shard);
    answers = [{ says: eve() }, { says: null }];
    expect(await show(shard)).toEqual(refusal(way));
    asked = [];
    answers = [{ says: eve() }];
    await letIn(await show(shard));
    expect(asked.length).toBe(2);
  });
});

it("a socket refused so stays without the user after an eviction", async () => {
  const shard = newShard();
  answers = [{ says: eve(), then: () => revoke(shard) }, { says: null }];
  const c = await connect(shard);
  await hello(c, "c1", SESSION);
  expect(await writes(c)).toBeNull();
  await evictDurableObject(shardStub(shard));
  expect(await writes(c)).toBeNull();
  c.close();
});

it("a revocation that is not remembered counts for an upgrade for a minute", async () => {
  const shard = newShard();
  await revoke(shard, undefined, { forMs: 0 });
  const start = Date.now();
  try {
    for (const [s, questions] of [[55, 2], [65, 1]] as const) {
      vi.useFakeTimers({ toFake: ["Date"], now: start + s * 1000 });
      asked = [];
      answers = [{ says: eve() }];
      await letIn(await ways.upgrade!(shard, SESSION));
      expect([s, asked.length]).toEqual([s, questions]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("claims outside ASCII reach the shard whole with an upgrade", async () => {
  for (const name of ["João", "Łukasz", "漢字"]) {
    const shard = newShard();
    answers = [{ says: eve({ sid: "s1", name }) }];
    const out = await ways.upgrade!(shard, SESSION);
    const claims = await runInDurableObject(shardStub(shard), (_i: Shard, st) => st.getWebSockets().map((ws) => (ws.deserializeAttachment() as { identity: Identity }).identity.claims));
    expect(claims).toEqual([{ sid: "s1", name }]);
    await letIn(out);
  }
});

describe("how long a revocation is remembered", () => {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  const kept = async (shard: string) => (await runInDurableObject(shardStub(shard), (_i: Shard, st) => st.storage.sql.exec("SELECT until - at AS ms FROM _ember_revoked").toArray()))[0]?.ms;

  it("as long as a token lives and a minute more, 10 minutes at least and a day at most; the call's own `forMs` goes first", async () => {
    for (const [what, ttl, ms] of [
      ["a hook that does not say", undefined, 10 * MIN],
      ["5 minutes", () => 300, 10 * MIN],
      ["an hour", () => Promise.resolve(3_600), 61 * MIN],
      ["a week", () => WEEK, DAY],
      ["no limit known", () => null, DAY],
      ["a hook that fails to say", () => { throw new Error("injected"); }, DAY],
      ["one that never says", () => new Promise<number>(() => {}), DAY],
    ] as const) {
      const shard = newShard();
      if (ttl) hook.tokenTtl = ttl;
      await revoke(shard);
      expect([what, await kept(shard)]).toEqual([what, ms]);
      expect(await revokeMsOf(hook)).toBe(ms);
    }
    const shard = newShard();
    hook.tokenTtl = () => 3_600;
    await revoke(shard, undefined, { forMs: 5_000 });
    expect(await kept(shard)).toBe(5_000);
  });

  it("`auth/revoke`: a JWT of an hour stays refused until it ends", async () => {
    const shard = newShard();
    const auth = config.auth!;
    const jwt: Identity = { subject: "eve", iat: nowS() - 5, exp: nowS() + 3_600, claims: { sid: "s1" } };
    const write = () => (shardStub(shard) as unknown as Shard).mutation(shard, "app:write", {}, jwt);
    Object.assign(auth, { tokenTtl: () => 3_600, admin: { users: async () => ({}), sessions: async () => [], revoke: async () => ({ revoked: 1 }) } });
    try {
      expect(await write()).toMatchObject({ ok: true, value: "eve" });
      const r = await SELF.fetch("http://ember/api/_ember/auth/revoke", { method: "POST", headers: { authorization: `Bearer ${(env as { EMBER_ADMIN_TOKEN?: string }).EMBER_ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ userId: "eve", shards: [shard] }) });
      expect(r.status).toBe(200);
      expect(await kept(shard)).toBe(61 * MIN);
      for (const later of [0, 11, 59]) {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + later * MIN });
        expect(await write()).toMatchObject({ ok: false, error: { code: "unauthenticated", revoked: true } });
        vi.useRealTimers();
      }
    } finally {
      vi.useRealTimers();
      delete (auth as { tokenTtl?: unknown }).tokenTtl;
      delete (auth as { admin?: unknown }).admin;
    }
  });
});
