// #651: a session token says nothing about its claims' age, so its identity ends after a while (`EmberAuthHook.renews`)
// and the shard asks about the token again: before that end behind the traffic, after it with everything waiting. Here the
// Auth object is a map (`sessions`); packages/auth/test/plugins/claims.test.ts has the real one, and
// packages/client/test/workerd/renewal.workerd.test.ts the real client.
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { defineApp, defineSchema, defineTable, fromAuth, mutation, query, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import type { TokenRenewal } from "../src/config.ts";
import type { Identity } from "../src/engine-types.ts";
import { connect as dial, hello, is, shardStub, sleep, type Client } from "./helpers.ts";
import type { Attachment, Shard } from "../src/shard.ts";
import { TokenChecks, type Asker } from "../src/token-checks.ts";
import type { ClientMessage, ServerMessage } from "../src/protocol.ts";
import { config } from "./worker.ts";

const HOUR = 3_600;
interface Session {
  claims: Record<string, unknown>;
  /** Seconds that an answer holds. */
  ttl: number;
  /** The session's own end (seconds). */
  ends?: number;
  gone?: boolean;
  /** What no hook may say. */
  operator?: NonNullable<Identity["operator"]>;
  /** The last answer about it, as the hook gave it. */
  gave?: Identity;
}
const sessions = new Map<string, Session>();
/** Every look at a token, and what it waits for. */
let asked: string[] = [];
/** Whose each of them said the token was. */
let known: (TokenRenewal | undefined)[] = [];
let gate: Promise<unknown> | null = null;
let down = false;
let renews: boolean | undefined = true;
/** What the shard asked `shardOf`. */
let placed: unknown[] = [];
/** Runs in `shardOf`, which is asked as a check begins: in the turn of the frame that is due for one, before it runs. */
let onPlace: (() => void) | null = null;
/** How often `app:list` ran. */
let lists = 0;
const verify = async (token: string, o?: { renewal?: TokenRenewal }): Promise<Identity | null> => {
  asked.push(token);
  known.push(o?.renewal);
  const s = sessions.get(token);
  const claims = { ...s?.claims };
  await gate;
  if (down) throw new Error("injected: the Auth object cannot be reached");
  if (!s || s.gone) return null;
  return (s.gave = { subject: "ann", claims, exp: Math.min(Date.now() / 1000 + s.ttl, s.ends ?? Infinity), ...(s.operator ? { operator: s.operator } : {}) });
};

type Ctx = { auth: { getUserIdentity(): Identity | null }; db: { insert(t: string, d: unknown): unknown; query(t: string): { collect(): Array<{ body: string }> } } };
const org = (ctx: unknown) => (ctx as Ctx).auth.getUserIdentity()?.claims?.org ?? null;
const bodies = (ctx: unknown) => (ctx as Ctx).db.query("notes").collect().map((n) => n.body);
const byOrg = { org: fromAuth("org") } as never;
const functions = {
  app: {
    list: query({ handler: (ctx) => (lists++, bodies(ctx)) }),
    org: query({ handler: (ctx) => ({ org: org(ctx), notes: bodies(ctx).length }) }),
    mine: query({ shard: byOrg, handler: (ctx: unknown) => bodies(ctx) } as never),
    add: mutation({ args: { body: v.string() }, handler: (ctx, { body }) => (void (ctx as unknown as Ctx).db.insert("notes", { body }), org(ctx)) }),
  },
};

beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  setEmberConfig({
    ...base,
    app: defineApp({
      channels: {
        "room:*": { authorize: (identity) => identity?.claims?.org !== "out" },
        "short:*": { authorize: (identity, { param }) => (identity?.exp ?? Infinity) < Number(param) },
      },
    }),
    schema: defineSchema({ tables: { notes: defineTable({ body: v.string() }) } }),
    functions,
    auth: { verify, renews: () => renews === true, shardOf: (token: string, renewal: unknown) => (placed.push([token, renewal]), onPlace?.(), 3) },
  } as never);
  // The upgrade is the Worker's, which has its own config.
  vi.spyOn(config.auth!, "verify").mockImplementation(verify);
});
afterAll(() => {
  vi.restoreAllMocks();
  setEmberConfig(config);
});
const logged = vi.spyOn(console, "error").mockImplementation(() => {});
beforeEach(() => {
  logged.mockClear();
  [asked, known, gate, down, renews, onPlace] = [[], [], null, false, true, null];
});

let n = 0;
const session = (claims: Record<string, unknown> = { org: "a" }, ttl = HOUR): string => {
  const token = `sess${++n}`;
  sessions.set(token, { claims, ttl });
  return token;
};
const newShard = () => `org:a${++n}`;
type Inside = { tokenChecks: TokenChecks; saveAttachment(ws: WebSocket, att: Attachment): boolean; renewing: Map<string, unknown> };
const inside = <T>(shard: string, f: (i: Inside, st: DurableObjectState) => T | Promise<T>) => runInDurableObject(shardStub(shard), (i: Shard, st) => f(i as unknown as Inside, st));
const attachments = (shard: string) => inside(shard, (_i, st) => st.getWebSockets().map((ws) => ws.deserializeAttachment() as Attachment));
/** The time of every socket passes: into the last part of its identity's life (`due`), or past its end. */
const pass = (shard: string, to: "due" | "end") =>
  inside(shard, (i, st) => {
    for (const ws of st.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.renew === undefined) continue;
      i.saveAttachment(ws, { ...att, renew: 1, identity: { ...att.identity!, exp: to === "end" ? 1 : Date.now() / 1000 + 60 } });
    }
  });
const limits = (shard: string, l: Partial<TokenChecks["limits"]>) => inside(shard, (i) => void Object.assign(i.tokenChecks.limits, l));
const opened: Client[] = [];
async function open(shard: string, token: string, features = ["ident", "ephemeral"]) {
  const c = await dial(shard, { token });
  opened.push(c);
  await hello(c, crypto.randomUUID(), undefined, features);
  return c;
}
const closing = (c: Client) => new Promise<number>((r) => c.ws.addEventListener("close", (e) => r(e.code)));
type Snap = Extract<ServerMessage, { t: "snap" }> & { value?: unknown };
async function sub(c: Client, qid: string, fn = "app:list") {
  c.send({ t: "sub", qid, fn, args: {} });
  return (await c.waitFor<Snap>(is("snap", (m) => m.qid === qid))).value;
}
const add = (c: Client, mid: string, body = mid) => c.send({ t: "mut", mid, fn: "app:add", args: { body } } as ClientMessage);
const answer = (c: Client, mid: string, ms?: number) => c.waitFor<Extract<ServerMessage, { t: "mres" }>>(is("mres", (m) => m.mid === mid), ms);
/** For hundreds of commits, thousands of frames or many MiB: 1 s on a laptop, more than 5 on a busy runner. They only have to be done. */
const MANY = 30_000;
/** A commit by nobody's socket. */
const commit = async (shard: string, body: string) => {
  const res = await SELF.fetch("http://ember/api/mutation", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:add", args: { body }, shard }) });
  expect(res.status).toBe(200);
};
const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 5_000) => {
  for (const end = Date.now() + ms; !(await ok()); await sleep(5)) if (Date.now() > end) throw new Error(`not seen: ${what}`);
};
const wrote = (shard: string) => inside(shard, (_i, st) => st.storage.sql.exec("SELECT body FROM notes").toArray().map((x) => x.body));
/** What `gate` holds, until it is called. */
const held = () => {
  let release!: () => void;
  gate = new Promise<void>((r) => (release = () => ((gate = null), r())));
  return release;
};

describe("before the end of the identity", () => {
  it("one check for all the sockets of a session, once per period; in place, with no snapshot", async () => {
    const shard = newShard();
    const token = session();
    const clients = await Promise.all(Array.from({ length: 12 }, () => open(shard, token)));
    for (const c of clients) await sub(c, "l");
    asked = [];
    await commit(shard, "one");
    for (const c of clients) await c.waitFor(is("patch"));
    expect(asked).toEqual([]); // not due
    for (const period of [1, 2]) {
      await pass(shard, "due");
      // A period later: what the last check said is due again too.
      await inside(shard, (i) => i.tokenChecks.forget(() => true));
      await commit(shard, "two");
      for (const c of clients) await c.waitFor(is("patch"));
      await until(async () => (await attachments(shard)).every((a) => a.renew! > 1), "every socket renewed");
      expect(asked).toEqual(Array.from({ length: period }, () => token));
    }
    // Sockets due later in the same period go by the answer that is there.
    await pass(shard, "due");
    await commit(shard, "three");
    await until(async () => (await attachments(shard)).every((a) => a.renew! > 1), "renewed from the answer");
    expect(asked.length).toBe(2);
    for (const c of clients) {
      await c.waitFor(is("patch"));
      expect(c.frames.filter((m) => m.t !== "patch")).toEqual([]);
    }
  });

  it("the sockets opened together ask at different times, all in the last fifth", async () => {
    const shard = newShard();
    const token = session({}, 1_000);
    for (let i = 0; i < 20; i++) await open(shard, token);
    const left = (await attachments(shard)).map((a) => a.identity!.exp! * 1000 - a.renew!);
    expect(Math.min(...left)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...left)).toBeLessThanOrEqual(200_100);
    expect(new Set(left.map((x) => Math.round(x / 1000))).size).toBeGreaterThan(5);
  });

  it("a claim that changed: every subscription again, and channels too", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    expect(await sub(c, "o", "app:org")).toEqual({ org: "a", notes: 0 });
    c.send({ t: "join", ch: "room:1", ref: 1 } as ClientMessage);
    await c.waitFor((m) => m.t === "joined");
    sessions.get(token)!.claims = { org: "out" };
    await pass(shard, "due");
    add(c, "m1");
    // Nothing waited: it still ran under the identity that holds.
    expect(await answer(c, "m1")).toMatchObject({ ok: true, value: "a" });
    expect((await c.waitFor<Snap>(is("snap", (m) => m.qid === "o"))).value).toMatchObject({ org: "out" });
    await c.waitFor((m) => m.t === "left");
    add(c, "m2");
    expect(await answer(c, "m2")).toMatchObject({ value: "out" });
  });

  it("the same claims until a later time: a channel that reads the time asks again, the others say nothing", async () => {
    const shard = newShard();
    const token = session({ org: "a" }, 600);
    const c = await open(shard, token);
    const short = `short:${Math.floor(Date.now() / 1000) + 1_800}`;
    for (const ch of ["room:1", short]) {
      c.send({ t: "join", ch } as ClientMessage);
      await c.waitFor((m) => m.t === "joined");
    }
    sessions.get(token)!.ttl = HOUR;
    await pass(shard, "due");
    add(c, "m1");
    expect(await c.waitFor((m) => m.t === "left")).toMatchObject({ ch: short, code: "channel_denied" });
    expect(await answer(c, "m1")).toMatchObject({ ok: true });
    expect(c.frames).toEqual([]);
  });

  it("a session revoked between two checks ends at the next one, before the identity's end", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await sub(c, "l");
    sessions.get(token)!.gone = true;
    await commit(shard, "still seen");
    await c.waitFor(is("patch"));
    await pass(shard, "due");
    await commit(shard, "the check's traffic");
    expect(await c.waitFor(is("authExpired"))).toEqual({ t: "authExpired" });
    c.frames.length = 0;
    await commit(shard, "not seen");
    add(c, "m1");
    expect(await answer(c, "m1")).toMatchObject({ ok: false, error: { code: "auth_expired" } });
    expect(c.frames.filter((m) => m.t === "patch")).toEqual([]);
    expect((await attachments(shard))[0]).not.toHaveProperty("token");
    // Asked no more.
    expect(asked.length).toBe(2);
  });

  it("the socket keeps an identity of its own: what the hook does to the one it gave changes nothing", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await sub(c, "l");
    await pass(shard, "due");
    await commit(shard, "traffic");
    await until(async () => (await attachments(shard))[0]!.renew! > 1, "renewed");
    sessions.get(token)!.gave!.claims!.org = "changed later";
    add(c, "m1");
    expect(await answer(c, "m1")).toMatchObject({ ok: true, value: "a" });
  });

  it("an answer older than the socket's own, still good for another socket, is not taken", async () => {
    const shard = newShard();
    const token = session({ org: "a" }, 30);
    const first = await open(shard, token);
    await sub(first, "l");
    await pass(shard, "due");
    // Its answer ends in 30 s; the sockets here hold theirs for 60 s after `pass`.
    asked = [];
    await inside(shard, (i, st) => {
      for (const ws of st.getWebSockets()) {
        const att = ws.deserializeAttachment() as Attachment;
        i.saveAttachment(ws, { ...att, identity: { ...att.identity!, exp: Date.now() / 1000 + 5 } });
      }
    });
    await commit(shard, "traffic");
    await until(async () => (await attachments(shard))[0]!.renew! > 1, "renewed");
    first.ws.close();
    sessions.set(token, { claims: { org: "b" }, ttl: HOUR });
    const second = await open(shard, token);
    await sub(second, "l");
    asked = [];
    await pass(shard, "due");
    await commit(shard, "more");
    await second.waitFor(is("patch"));
    add(second, "m1");
    expect(await answer(second, "m1")).toMatchObject({ ok: true, value: "b" });
    add(second, "m2");
    expect(await answer(second, "m2")).toMatchObject({ ok: true, value: "b" });
    expect(asked).toEqual([]);
  });

  it("the Auth object out of reach: nothing is lost while the identity holds, and it is not asked at every frame", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    await sub(c, "l");
    asked = [];
    down = true;
    await pass(shard, "due");
    for (const b of ["x", "y", "z"]) {
      await commit(shard, b);
      await c.waitFor(is("patch"));
    }
    expect(asked.length).toBe(1);
    expect(c.frames).toEqual([]);
  });

  it("the session's own end gives no later one: asked again only then", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await sub(c, "l");
    await pass(shard, "due");
    const [{ identity }] = (await attachments(shard)) as [Attachment];
    sessions.get(token)!.ends = identity!.exp!;
    asked = [];
    for (const b of ["x", "y", "z"]) {
      await commit(shard, b);
      await c.waitFor(is("patch"));
      await until(async () => (await attachments(shard))[0]!.renew! > 1, "looked at");
    }
    expect(asked.length).toBe(1);
    expect((await attachments(shard))[0]!.renew).toBe(identity!.exp! * 1000);
  });
});

describe("after the end of the identity", () => {
  it("a patch and frames wait, in order, then every value comes again; no `authExpired`", async () => {
    const shard = newShard();
    const token = session();
    const [c, d] = [await open(shard, token), await open(shard, token)];
    for (const x of [c, d]) await sub(x, "o", "app:org");
    asked = [];
    const release = held();
    await pass(shard, "end");
    sessions.get(token)!.claims = { org: "b" };
    await commit(shard, "held");
    add(c, "m1");
    c.send({ t: "q", qid: "q1", fn: "app:org", args: {} });
    c.send({ t: "sub", qid: "l", fn: "app:list", args: {} });
    await sleep(50);
    expect([...c.frames, ...d.frames]).toEqual([]);
    expect(await wrote(shard)).toEqual(["held"]);
    release();
    expect(await c.waitFor<Snap>(is("snap", (m) => m.qid === "o"))).toMatchObject({ value: { org: "b", notes: 1 } });
    expect(await d.waitFor<Snap>(is("snap", (m) => m.qid === "o"))).toMatchObject({ value: { org: "b", notes: 1 } });
    expect(await answer(c, "m1")).toMatchObject({ ok: true, value: "b" });
    expect(await c.waitFor(is("qres"))).toMatchObject({ value: { org: "b" } });
    await c.waitFor(is("snap", (m) => m.qid === "l"));
    // The two sockets, their patches and all these frames: one look at the token.
    expect(asked).toEqual([token]);
    expect([...c.frames, ...d.frames].filter((m) => m.t === "authExpired" || m.t === "err")).toEqual([]);
  });

  it("channels too: a join and a message wait for the answer", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await pass(shard, "end");
    const other = await open(shard, session());
    other.send({ t: "join", ch: "room:1", ref: 1 } as ClientMessage);
    await other.waitFor((m) => m.t === "joined");
    const release = held();
    c.send({ t: "join", ch: "room:1", ref: 1 } as ClientMessage);
    c.send({ t: "pub", ch: "room:1", data: "hi" } as ClientMessage);
    await until(() => asked.length === 3, "asked");
    expect(c.frames).toEqual([]);
    release();
    await c.waitFor((m) => m.t === "joined");
    await other.waitFor((m) => m.t === "msg");
    expect(c.frames.filter((m) => m.t === "left" || m.t === "err")).toEqual([]);
  });

  it("the claim that names the shard changed: `WrongShard`, and no value under the new identity", async () => {
    const shard = `org:x${++n}`;
    const org = shard.slice(4);
    const token = session({ org });
    const c = await open(shard, token);
    await commit(shard, "secret");
    expect(await sub(c, "m", "app:mine")).toEqual(["secret"]);
    sessions.get(token)!.claims = { org: "elsewhere" };
    await pass(shard, "end");
    await commit(shard, "secret too");
    expect(await c.waitFor(is("err"))).toMatchObject({ qid: "m", code: "WrongShard" });
    await commit(shard, "secret three");
    c.send({ t: "q", qid: "last", fn: "app:org", args: {} });
    await c.waitFor(is("qres"));
    expect(c.frames).toEqual([]);
    expect(c.raw.join()).not.toContain("secret too");
  });

  it("the session is gone: `authExpired`, the waiting frames refused, nothing ran", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await sub(c, "l");
    sessions.get(token)!.gone = true;
    await pass(shard, "end");
    add(c, "m1");
    expect(await answer(c, "m1")).toMatchObject({ ok: false, error: { code: "auth_expired" } });
    await c.waitFor(is("authExpired"));
    expect(await wrote(shard)).toEqual([]);
    // A fresh token goes on from there.
    c.send({ t: "auth", token: session() });
    await c.waitFor(is("snap", (m) => m.qid === "l"));
  });

  it("the Auth object back within the limit: the frames run, once", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    await limits(shard, { firstWaitMs: 20 });
    await sub(c, "l");
    asked = [];
    down = true;
    await pass(shard, "end");
    add(c, "m1");
    await until(() => asked.length >= 3, "asked again and again");
    expect(c.frames).toEqual([]);
    down = false;
    expect(await answer(c, "m1")).toMatchObject({ ok: true });
    expect(await wrote(shard)).toEqual(["m1"]);
  });

  it("the Auth object out of reach for longer: closed with 1013, every socket of the session, and nothing ran", async () => {
    const shard = newShard();
    const token = session();
    const [c, d] = [await open(shard, token), await open(shard, token)];
    await limits(shard, { firstWaitMs: 20, insistMs: 300 });
    for (const x of [c, d]) await sub(x, "l");
    down = true;
    await pass(shard, "end");
    const codes = Promise.all([closing(c), closing(d)]);
    await commit(shard, "held");
    add(c, "m1");
    expect(await codes).toEqual([1013, 1013]);
    expect([...c.frames, ...d.frames]).toEqual([]);
    expect(await wrote(shard)).toEqual(["held"]);
  });

  it("a check that never answers is given up, and another one made", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    await limits(shard, { firstWaitMs: 5, attemptMs: 50 });
    asked = [];
    held();
    await pass(shard, "end");
    add(c, "m1");
    await until(() => asked.length >= 1, "asked");
    gate = null;
    expect(await answer(c, "m1")).toMatchObject({ ok: true });
  });

  for (const [what, frames] of [
    ["too many frames", Array.from({ length: 300 }, (_, i) => `f${i}`)],
    ["too many bytes", Array.from({ length: 6 }, (_, i) => String(i).repeat(300_000))],
  ] as const) {
    it(`${what} behind the check: closed with 1013, none ran and none is answered`, async () => {
      const shard = newShard();
      const c = await open(shard, session());
      const release = held();
      await pass(shard, "end");
      const code = closing(c);
      for (const [i, f] of frames.entries()) add(c, `m${i}`, f);
      expect(await code).toBe(1013);
      release();
      await sleep(20);
      expect(await wrote(shard)).toEqual([]);
      expect(c.frames).toEqual([]);
    });
  }

  it("a socket closed by its client while it waits: nothing of it runs, and the shard goes on", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    const release = held();
    await pass(shard, "end");
    add(c, "m1");
    await until(() => inside(shard, (i) => i.renewing.size === 1), "waiting");
    c.close();
    await until(async () => (await attachments(shard)).length === 0, "closed");
    release();
    await until(() => inside(shard, (i) => i.renewing.size === 0), "over");
    expect(await wrote(shard)).toEqual([]);
    await commit(shard, "alive");
  });

  it("a renewed identity too large for the socket: told so, and closed", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await sub(c, "l");
    sessions.get(token)!.claims = { pad: "x".repeat(17_000) };
    await pass(shard, "end");
    const code = closing(c);
    add(c, "m1");
    expect(await code).toBe(4401);
    expect(c.frames).toMatchObject([{ t: "err", code: "unauthenticated", message: expect.stringMatching(/does not fit in this WebSocket/) }]);
    expect(await wrote(shard)).toEqual([]);
  });

  it("no room was left for the token: closed with 1013 at the end, never told `authExpired`", async () => {
    const shard = newShard();
    const token = `sess${++n}${"t".repeat(8_000)}`;
    sessions.set(token, { claims: { pad: "x".repeat(9_000) }, ttl: HOUR });
    const c = await open(shard, token);
    expect((await attachments(shard))[0]).not.toHaveProperty("token");
    await pass(shard, "end");
    const code = closing(c);
    add(c, "m1");
    expect(await code).toBe(1013);
    expect(c.frames).toEqual([]);
  });

  it("a revocation while the check runs wins: what the check says from before it is not used", async () => {
    const shard = newShard();
    const token = session();
    const c = await open(shard, token);
    await sub(c, "l");
    const release = held();
    await pass(shard, "end");
    add(c, "m1");
    await until(() => asked.length === 2, "asked");
    expect(await shardStub(shard).revokeSockets(shard, { claim: "org", value: "a" }, { forMs: 0 })).toEqual({ sockets: 1 });
    expect(await c.waitFor(is("authExpired"))).toEqual({ t: "authExpired", revoked: true });
    release();
    expect(await answer(c, "m1")).toMatchObject({ ok: false, error: { code: "auth_expired" } });
    expect(await wrote(shard)).toEqual([]);
  });

  it("a revocation that reaches only what the check says: remembered, the access ends; not remembered, the token is asked again", async () => {
    for (const forMs of [60_000, 0]) {
      const shard = newShard();
      const token = session();
      const c = await open(shard, token);
      await sub(c, "l");
      asked = [];
      const release = held();
      await pass(shard, "end");
      // Joined an organization, is asked about, and is out of it again before the answer comes.
      sessions.get(token)!.claims = { org: "b" };
      add(c, "m1");
      await until(() => asked.length === 1, "asked");
      if (!forMs) sessions.get(token)!.claims = { org: "a" };
      expect(await shardStub(shard).revokeSockets(shard, { claim: "org", value: "b" }, { forMs })).toEqual({ sockets: 0 });
      release();
      if (forMs) {
        expect(await c.waitFor(is("authExpired"))).toEqual({ t: "authExpired", revoked: true });
        // No value of what it says was sent on the way.
        expect(c.frames.filter(is("snap"))).toEqual([]);
        expect(await answer(c, "m1")).toMatchObject({ ok: false, error: { code: "auth_expired" } });
      } else expect(await answer(c, "m1")).toMatchObject({ ok: true, value: "a" });
      expect(asked.length).toBe(2);
    }
  });

  it("the revocations of others do not hold a check up", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    asked = [];
    const release = held();
    await pass(shard, "end");
    add(c, "m1");
    await until(() => asked.length === 1, "asked");
    for (let i = 0; i < 3; i++) await shardStub(shard).revokeSockets(shard, { claim: "sid", value: `other${i}` });
    release();
    expect(await answer(c, "m1")).toMatchObject({ ok: true });
    expect(asked.length).toBe(1);
  });

  it("signed out while a check hangs: its frames wait for nothing, however many they are", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    await sub(c, "l");
    const release = held();
    await pass(shard, "end");
    await commit(shard, "traffic");
    await until(async () => (await attachments(shard))[0]?.renew === 0, "waits");
    c.send({ t: "auth", token: null });
    await c.waitFor<Snap>(is("snap", (m) => m.qid === "l"));
    for (let i = 0; i < 270; i++) {
      c.send({ t: "q", qid: `q${i}`, fn: "app:org", args: {} });
      expect(await c.waitFor(is("qres", (m) => m.qid === `q${i}`))).toMatchObject({ ok: true });
    }
    release();
  });

  it("a clock set back while a socket waits: the patch that it did not get is made up for", async () => {
    const shard = newShard();
    const token = session({ org: "a" }, 60);
    const c = await open(shard, token);
    await sub(c, "l");
    const release = held();
    const real = Date.now;
    const [att] = (await attachments(shard)) as [Attachment];
    const ahead = att.identity!.exp! * 1000 - real() + 5;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
    try {
      await commit(shard, "missed");
      await until(async () => (await attachments(shard))[0]?.renew === 0, "waits");
    } finally {
      clock.mockRestore();
    }
    // An end before the one it had, too: that one is over all the same.
    sessions.get(token)!.ttl = 30;
    release();
    expect((await c.waitFor<Snap>(is("snap", (m) => m.qid === "l"))).value).toEqual(["missed"]);
  });

  it("another session's token, sent while the check runs, is not written over by it", async () => {
    const shard = newShard();
    const c = await open(shard, session({ org: "a" }));
    await sub(c, "o", "app:org");
    const release = held();
    await pass(shard, "end");
    await commit(shard, "held");
    await until(() => asked.length === 2, "asked");
    c.send({ t: "auth", token: session({ org: "b" }) });
    await until(() => asked.length === 3, "the frame's check");
    release();
    expect(await c.waitFor<Snap>(is("snap", (m) => m.qid === "o"))).toMatchObject({ value: { org: expect.any(String) } });
    c.send({ t: "q", qid: "q", fn: "app:org", args: {} });
    expect(await c.waitFor(is("qres"))).toMatchObject({ value: { org: "b" } });
  });

  it("an eviction while something waits: the socket says so, and is closed with 1013 at the next boot", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    await sub(c, "l");
    const release = held();
    await pass(shard, "end");
    add(c, "m1");
    await until(async () => (await attachments(shard))[0]?.renew === 0, "said");
    release();
    expect(await answer(c, "m1")).toMatchObject({ ok: true });
    expect((await attachments(shard))[0]!.renew).toBeGreaterThan(0);
    // The test's eviction waits for what runs, so nothing is lost by it: the socket is left as one that lost its frames.
    await inside(shard, (_i, st) => st.getWebSockets()[0]!.serializeAttachment({ ...(st.getWebSockets()[0]!.deserializeAttachment() as Attachment), renew: 0 }));
    const code = closing(c);
    await evictDurableObject(shardStub(shard));
    await commit(shard, "boot");
    expect(await code).toBe(1013);
    expect(await wrote(shard)).toEqual(["m1", "boot"]);
  });

  it("the same, and the next boot is by a runtime that refuses the shard, whose tables are newer: closed too", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    const d = await open(shard, session());
    await sub(c, "l");
    await inside(shard, (_i, st) => {
      const ws = st.getWebSockets().find((x) => (x.deserializeAttachment() as Attachment).token === `sess${n - 1}`)!;
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), renew: 0 });
      st.storage.sql.exec("UPDATE _ember_rt_meta SET v = '99' WHERE k = 'rt_schema'");
    });
    const code = closing(c);
    await evictDurableObject(shardStub(shard));
    await shardStub(shard).status(shard);
    expect(await code).toBe(1013);
    expect(await d.waitFor(is("err"))).toMatchObject({ code: "RuntimeSchemaTooNew" });
  });

  it("an eviction with nothing waiting: the renewal goes on after the wake", async () => {
    const shard = newShard();
    const c = await open(shard, session());
    await sub(c, "l");
    await pass(shard, "end");
    await evictDurableObject(shardStub(shard));
    asked = [];
    await commit(shard, "after the wake");
    expect((await c.waitFor<Snap>(is("snap", (m) => m.qid === "l"))).value).toEqual(["after the wake"]);
    expect(asked.length).toBe(1);
  });
});

it("by the clock: an identity of a second goes on for longer, on one socket", async () => {
  // The test's own clock: a computer that stands still, or is slow, does not move it.
  let now = Date.now();
  onTestFinished(() => clock.mockRestore());
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const shard = newShard();
  const token = session({ org: "a" }, 1);
  const c = await open(shard, token);
  await sub(c, "o", "app:org");
  for (const end = now + 2_600; now < end; now += 100) {
    const mid = `m${++n}`;
    add(c, mid);
    expect(await answer(c, mid)).toMatchObject({ ok: true, value: "a" });
  }
  expect(c.frames.filter((m) => m.t !== "patch" && m.t !== "snap")).toEqual([]);
  // The upgrade's look, then about one a second.
  expect(asked.length).toBeGreaterThanOrEqual(3);
  expect(asked.length).toBeLessThanOrEqual(8);
});

describe("each kind of frame that waits for a renewal", () => {
  type Any = ServerMessage & Record<string, unknown>;
  /** The frame, its answer, what a good one has, and what a refused one is. */
  const FRAMES: Array<[string, ClientMessage, (m: Any) => boolean, object, object]> = [
    ["mut", { t: "mut", mid: "x", fn: "app:add", args: { body: "x" } }, (m) => m.t === "mres", { ok: true, value: "a" }, { ok: false, error: { code: "auth_expired" } }],
    ["q", { t: "q", qid: "x", fn: "app:list", args: {} }, (m) => m.t === "qres", { ok: true }, { ok: false, error: { code: "auth_expired" } }],
    ["sub", { t: "sub", qid: "x", fn: "app:list", args: {} }, (m) => (m.t === "snap" || m.t === "err") && m.qid === "x", { t: "snap" }, { t: "err", code: "auth_expired" }],
    ["join", { t: "join", ch: "room:2", ref: 7 }, (m) => m.ref === 7, { t: "joined" }, { t: "left", code: "auth_expired" }],
    ["pub", { t: "pub", ch: "room:1", data: "x", ref: 7 }, (m) => m.ref === 7, { t: "published" }, { t: "err", code: "auth_expired" }],
  ];
  /** A socket in `room:1`, which somebody else is in too. */
  async function joined(shard: string, token = session()) {
    const [c, other] = [await open(shard, token), await open(shard, session())];
    for (const x of [c, other]) {
      x.send({ t: "join", ch: "room:1", ref: 1 } as ClientMessage);
      await x.waitFor((m) => m.t === "joined");
    }
    return { c, other, sid: (await attachments(shard)).find((a) => a.token === token)!.sid };
  }
  const setTime = (shard: string, sid: string, exp: number, renew?: number) =>
    inside(shard, (i, st) => {
      for (const ws of st.getWebSockets()) {
        const { renew: _r, ...att } = ws.deserializeAttachment() as Attachment;
        if (att.sid === sid) i.saveAttachment(ws, { ...att, ...(renew !== undefined ? { renew } : {}), identity: { ...att.identity!, exp } } as Attachment);
      }
    });

  // In local workerd the clock moves while code runs, so the identity may end between any two looks at it.
  describe.each([["due for a renewal", true], ["not due yet", false]])("%s, and the identity ends at any look at the clock", (_, due) => {
    it.each(FRAMES)("%s: answered, and the client hears of nothing", async (_t, frame, isAnswer, good) => {
      const shard = newShard();
      const { c, sid } = await joined(shard);
      let looks = Infinity;
      let left = 0;
      for (; left <= looks; left++) {
        // (What the last check said would do for this one.)
        await inside(shard, (i) => i.tokenChecks.forget(() => true));
        const end = Math.floor(Date.now() / 1000) + 60;
        await setTime(shard, sid, end, due ? 1 : end * 1000);
        c.frames.length = 0;
        let now = end * 1000 - left;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
        try {
          c.send(frame);
          expect(await c.waitFor(isAnswer as never), `the end is ${left} looks away`).toMatchObject(good);
          looks = now - (end * 1000 - left);
        } finally {
          clock.mockRestore();
        }
        expect(c.frames.filter((m) => m.t === "authExpired" || m.t === "err" || m.t === "left"), `the end is ${left} looks away`).toEqual([]);
        if (frame.t === "sub") c.send({ t: "unsub", qid: "x" });
        if (frame.t === "join") c.send({ t: "leave", ch: "room:2" } as ClientMessage);
      }
      expect(left).toBeGreaterThan(2);
    });
  });

  it.each(FRAMES)("%s: refused at the end of an identity that the shard does not renew", async (_t, frame, isAnswer, _good, bad) => {
    const jwt = `${btoa("{}")}.${btoa(JSON.stringify({ sub: "ann" }))}.x${++n}`;
    for (const how of ["a JWT", "a session that is gone"]) {
      const token = how === "a JWT" ? jwt : session();
      sessions.set(token, { claims: { org: "a" }, ttl: HOUR });
      const shard = newShard();
      const { c, sid } = await joined(shard, token);
      if (how === "a JWT") await setTime(shard, sid, 1);
      else {
        sessions.get(token)!.gone = true;
        await pass(shard, "end");
        c.send({ t: "q", qid: "ends it", fn: "app:list", args: {} });
        await c.waitFor(is("qres"));
      }
      asked = [];
      c.frames.length = 0;
      c.send(frame);
      expect(await c.waitFor(isAnswer as never), how).toMatchObject(bad);
      if (how === "a JWT") expect(c.frames.filter(is("authExpired"))).toEqual([{ t: "authExpired" }]);
      expect(asked).toEqual([]);
      expect(await wrote(shard)).toEqual([]);
    }
  });

  it.each(FRAMES)("%s: refused by a revocation that comes after the frame was let through, before it runs", async (_t, frame, isAnswer, _good, bad) => {
    // Remembered, and not.
    for (const forMs of [60_000, 0]) {
      const shard = newShard();
      const { c, sid } = await joined(shard);
      await setTime(shard, sid, Date.now() / 1000 + 60, 1);
      await inside(shard, (i) => {
        i.tokenChecks.forget(() => true);
        onPlace = () => ((onPlace = null), void (i as unknown as Shard).revokeSockets(shard, { claim: "org", value: "a" }, { forMs }));
      });
      c.send(frame);
      expect(await c.waitFor(isAnswer as never), `for ${forMs} ms`).toMatchObject(bad);
      expect(onPlace).toBeNull();
      expect(await wrote(shard)).toEqual([]);
    }
  });

  it.each(FRAMES)("%s: does not run on a socket that is closed after the frame was let through", async (_t, frame) => {
    const shard = newShard();
    const { c, other, sid } = await joined(shard);
    await setTime(shard, sid, Date.now() / 1000 + 60, 1);
    await inside(shard, (i) => {
      i.tokenChecks.forget(() => true);
      onPlace = () => ((onPlace = null), void (i as unknown as Shard).revokeSockets(shard, { claim: "org", value: "a" }, { forMs: 0, close: true }));
    });
    // (Not reached by the revocation: it would hear a message.)
    await inside(shard, (i, st) => {
      for (const ws of st.getWebSockets()) {
        const att = ws.deserializeAttachment() as Attachment;
        if (att.sid !== sid) i.saveAttachment(ws, { ...att, identity: { ...att.identity!, claims: { org: "b" } } });
      }
    });
    other.frames.length = 0;
    lists = 0;
    const closed = closing(c);
    c.send(frame);
    expect(await closed).toBe(4401);
    expect(lists).toBe(0);
    expect(await wrote(shard)).toEqual([]);
    expect(other.frames.filter(is("msg"))).toEqual([]);
  });

  // Not reached by `revokeSockets`, which ends the access of every socket itself: the last word is still the revocation's.
  describe("an access that a remembered revocation reaches, and that was not ended", () => {
    /** The answer to `frame`; the revocation is remembered for `looks` more looks at the clock. */
    async function revoked(frame: ClientMessage, isAnswer: (m: Any) => boolean, ended: boolean, looks: number) {
      const shard = newShard();
      const { c, sid } = await joined(shard);
      const start = Date.now();
      await setTime(shard, sid, ended ? 1 : start / 1000 + HOUR, ended ? 1 : start + HOUR * 1000);
      await inside(shard, (i, st) => {
        st.storage.sql.exec("INSERT INTO _ember_revoked(k, at, until) VALUES (?, ?, ?)", 'claim:org="a"', start, start + looks);
        (i as unknown as { revocations: null }).revocations = null;
        i.tokenChecks.forget(() => true);
      });
      asked = [];
      c.frames.length = 0;
      let now = start;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
      try {
        c.send(frame);
        const m = await c.waitFor(isAnswer as never);
        return { m, looked: now - start, checked: asked.length > 0, told: c.frames.filter(is("authExpired")), rows: await wrote(shard) };
      } finally {
        clock.mockRestore();
      }
    }

    it.each(FRAMES)("%s: refused, and the client is told once", async (_t, frame, isAnswer, _good, bad) => {
      for (const ended of [true, false]) {
        const r = await revoked(frame, isAnswer, ended, 60_000);
        expect(r.m, `ended: ${ended}`).toMatchObject(bad);
        expect(r.told, `ended: ${ended}`).toEqual([{ t: "authExpired", revoked: true }]);
        expect([r.checked, r.rows], `ended: ${ended}`).toEqual([false, []]);
      }
    });

    it.each(FRAMES)("%s: when it lapses at any look at the clock, never run under the identity that ended", async (_t, frame, isAnswer, good, bad) => {
      const seen = new Set<boolean>();
      for (let left = 0, { looked } = await revoked(frame, isAnswer, true, 60_000); left <= looked; left++) {
        const r = await revoked(frame, isAnswer, true, left);
        // Good only under an identity that the token was asked for again.
        expect(r.m, `it lapses ${left} looks away`).toMatchObject(r.checked ? good : bad);
        seen.add(r.checked);
      }
      expect(seen).toEqual(new Set([true, false]));
    });
  });
});

const asker = (waits = () => true): Asker => ({ renewal: () => ({ subject: "ann" }), waits });

describe("a line of checks (`TokenChecks`), on a clock of the test's own", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const SECOND = 1_000;

  it("4,000 tokens at once and an Auth object that answers in 200 ms: each has its answer, however long the line", async () => {
    let calls = 0;
    const checks = new TokenChecks(async (token) => (calls++, await sleep(200), { subject: token, exp: Date.now() / 1000 + HOUR }));
    const answers = Promise.all(Array.from({ length: 4_000 }, (_, i) => checks.insist(`t${i}`, asker())));
    await vi.advanceTimersByTimeAsync(49 * SECOND);
    expect(calls).toBeGreaterThan(3_900);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect((await answers).filter((a) => a?.identity).length).toBe(4_000);
    expect(calls).toBe(4_000);
  });

  it("an Auth object that does not answer: nobody waits for much longer than one alone would", async () => {
    const from = Date.now();
    const checks = new TokenChecks(() => new Promise(() => undefined));
    const ends = Promise.all(Array.from({ length: 4_000 }, (_, i) => checks.insist(`t${i}`, asker()).then((a) => (expect(a).toBeNull(), Date.now() - from))));
    await vi.advanceTimersByTimeAsync(120 * SECOND);
    // 30 s, and the calls that were under way.
    expect(Math.max(...(await ends))).toBeLessThanOrEqual(40 * SECOND);
    expect((checks as unknown as { busy: number }).busy).toBe(0);
  });

  it.each([40, 160, 640])("%i tokens whose checks hang (one Auth shard of several): they end within a minute, and the others have their answer or end within 40 s", async (hung) => {
    const checks = new TokenChecks((token) => (token.startsWith("hung") ? new Promise(() => undefined) : sleep(100).then(() => ({ subject: token, exp: Date.now() / 1000 + HOUR }))));
    const took = async (token: string, from = Date.now()) => ({ ok: !!(await checks.insist(token, asker())), ms: Date.now() - from });
    const stuck = Promise.all(Array.from({ length: hung }, (_, i) => took(`hung${i}`)));
    const others: ReturnType<typeof took>[] = [];
    for (let i = 0; i < 60; i++) {
      others.push(took(`t${i}`));
      await vi.advanceTimersByTimeAsync(2.5 * SECOND);
    }
    await vi.advanceTimersByTimeAsync(120 * SECOND);
    const [dead, live] = [await stuck, await Promise.all(others)];
    expect(dead.some((x) => x.ok)).toBe(false);
    expect(Math.max(...dead.map((x) => x.ms))).toBeLessThanOrEqual(checks.limits.totalMs);
    expect(Math.max(...live.map((x) => x.ms))).toBeLessThanOrEqual(40 * SECOND);
    expect(live.at(-1)!.ok).toBe(true);
    expect((checks as unknown as { busy: number }).busy).toBe(0);
  });

  /** Tokens `<shard>:<n>`, asked for at a steady pace beside the 640 of each shard that hangs: how long each of the others took. */
  const beside = async (hang: number[], shardOf?: (token: string) => number | undefined) => {
    const flight = { all: 0, most: 0, one: new Map<string, number>(), mostOfOne: 0 };
    const checks = new TokenChecks(
      async (token) => {
        const shard = token.split(":")[0]!;
        flight.one.set(shard, (flight.one.get(shard) ?? 0) + 1);
        flight.most = Math.max(flight.most, ++flight.all);
        flight.mostOfOne = Math.max(flight.mostOfOne, flight.one.get(shard)!);
        try {
          await sleep(hang.includes(Number(shard)) ? 10 * SECOND : 100);
          if (hang.includes(Number(shard))) throw new Error("injected: it hangs");
          return { subject: token, exp: Date.now() / 1000 + HOUR };
        } finally {
          flight.all--;
          flight.one.set(shard, flight.one.get(shard)! - 1);
        }
      },
      () => [],
      shardOf,
    );
    const took = async (token: string, from = Date.now()) => ({ ok: !!(await checks.insist(token, asker())), ms: Date.now() - from });
    const stuck = hang.flatMap((k) => Array.from({ length: 640 }, (_, i) => took(`${k}:${i}`)));
    const others: ReturnType<typeof took>[] = [];
    for (let i = 0; i < 60; i++) {
      // More than have a place at once, each time.
      for (let j = 0; j < 40; j++) others.push(took(`9:${i}-${j}`));
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    await vi.advanceTimersByTimeAsync(120 * SECOND);
    expect((await Promise.all(stuck)).some((x) => x.ok)).toBe(false);
    expect((checks as unknown as { busy: number }).busy).toBe(0);
    return { others: await Promise.all(others), flight, groups: (checks as unknown as { groups: Map<unknown, unknown> }).groups.size };
  };
  const byShard = (token: string) => Number(token.split(":")[0]);

  it.each([[[1]], [[1, 2, 3]]])("Auth shards %j hang: the tokens of the others are answered as if all were well (#670)", async (hang) => {
    const well = await beside([], byShard);
    expect(well.others.every((x) => x.ok)).toBe(true);
    const r = await beside(hang, byShard);
    expect(r.others).toEqual(well.others);
    expect(r.flight.mostOfOne).toBe(16);
    expect(r.flight.most).toBe(16 * (hang.length + 1));
  });

  it("more of them hang than the total has places for: never more than 64 calls at once, and the others end within 40 s", async () => {
    const r = await beside([1, 2, 3, 4, 5, 6], byShard);
    expect(r.flight.most).toBe(64);
    expect(Math.max(...r.others.map((x) => x.ms))).toBeLessThanOrEqual(40 * SECOND);
    expect(r.others.at(-1)!.ok).toBe(true);
  });

  it.each<[string, (() => number | undefined) | undefined]>([
    ["is not there", undefined],
    ["does not say", () => undefined],
    ["throws", () => { throw new Error("injected"); }],
    ["says no number", () => Number.NaN],
  ])("a hook that %s: one count of 16, as with one Auth object", async (_what, shardOf) => {
    const r = await beside([1], shardOf);
    expect([r.flight.most, r.groups]).toEqual([16, 1]);
    expect(r.others.some((x) => x.ms > SECOND)).toBe(true);
  });

  it("a token between two tries: what others of its shard are answered meanwhile counts for it", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let calls = 0;
    const checks = new TokenChecks(
      async (token) => {
        if (token === "other") return { subject: token };
        if (token.startsWith("stuck")) await sleep(60 * SECOND);
        if (++calls === 1) {
          await sleep(9_900);
          throw new Error("injected");
        }
        return { subject: token, exp: Date.now() / 1000 + HOUR };
      },
      () => [],
      () => 1,
    );
    // Two rounds that hang, one try each: `t` has its place after 20 s, and its first try fails at 29.9 s.
    for (let i = 0; i < 32; i++) void checks.early(`stuck${i}`, 0, asker());
    const t = checks.insist("t", asker());
    await vi.advanceTimersByTimeAsync(29_950);
    expect(calls).toBe(1);
    await checks.early("other", 0, asker());
    await vi.advanceTimersByTimeAsync(SECOND);
    expect([(await t)?.identity?.subject, calls]).toEqual(["t", 2]);
  });

  it("a place that is free goes to who is longest in line, of whichever shard", async () => {
    const began: string[] = [];
    const checks = new TokenChecks(async (token) => (began.push(token), await sleep(100), { subject: token }), () => [], (token) => Number(token[0]));
    Object.assign(checks.limits, { concurrent: 1, total: 1 });
    const all = ["1a", "3a", "2a", "1b", "3b"].map((token) => checks.early(token, 0, asker()));
    await vi.advanceTimersByTimeAsync(SECOND);
    await Promise.all(all);
    expect(began).toEqual(["1a", "3a", "2a", "1b", "3b"]);
  });

  it("the shards that nobody asks any more are forgotten", async () => {
    const checks = new TokenChecks(async (token) => ({ subject: token }), () => [], (token) => Number(token));
    for (let i = 0; i < 500; i++) {
      await checks.early(`${i}`, 0, asker());
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    expect((checks as unknown as { groups: Map<unknown, unknown> }).groups.size).toBeLessThan(50);
  });

  it("a check that nobody waits for any more is not made, nor made again", async () => {
    const calls: string[] = [];
    const checks = new TokenChecks(async (token) => {
      calls.push(token);
      await sleep(200);
      if (token === "again") throw new Error("injected");
      return { subject: token };
    });
    checks.limits.concurrent = 1;
    let there = true;
    const first = checks.insist("first", asker());
    const gone = checks.insist("gone", asker(() => false));
    const both = [checks.insist("both", asker(() => false)), checks.insist("both", asker())];
    const again = checks.insist("again", asker(() => there));
    await vi.advanceTimersByTimeAsync(700);
    there = false;
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect([await first, await gone, await again].map((a) => a?.identity?.subject)).toEqual(["first", undefined, undefined]);
    expect((await Promise.all(both)).map((a) => a?.identity?.subject)).toEqual(["both", "both"]);
    expect(calls).toEqual(["first", "both", "again"]);
  });
});

it("`operator` in what the hook says at a renewal is not taken", async () => {
  const shard = newShard();
  const token = session();
  const c = await open(shard, token);
  sessions.get(token)!.operator = { claim: "org", value: "a" };
  for (const to of ["due", "end"] as const) {
    asked = [];
    await inside(shard, (i) => i.tokenChecks.forget(() => true));
    await pass(shard, to);
    add(c, `m-${to}`);
    await answer(c, `m-${to}`);
    await until(async () => asked.length === 1 && (await attachments(shard))[0]!.renew! > 1, "renewed");
    expect((await attachments(shard))[0]!.identity).not.toHaveProperty("operator");
  }
});

it("the hook is asked which Auth object answers (`shardOf`), with whose the token was", async () => {
  const shard = newShard();
  const token = session({ org: "a", sid: "s1" });
  const c = await open(shard, token);
  placed = [];
  await pass(shard, "end");
  await sub(c, "l");
  expect(placed).toEqual([[token, { subject: "ann", sid: "s1" }]]);
  expect(await inside(shard, (i) => [...(i.tokenChecks as unknown as { groups: Map<unknown, unknown> }).groups.keys()])).toEqual([3]);
});

it("the hook is told whose the token was, and whether the client sent something since its last check", async () => {
  const shard = newShard();
  const c = await open(shard, session({ org: "a", sid: "s1" }));
  known = [];
  await pass(shard, "end");
  await commit(shard, "x"); // nothing of the client's, and no subscription: nothing to ask for
  expect(known).toEqual([]);
  await sub(c, "l");
  await until(() => known.length === 1, "asked");
  await pass(shard, "end");
  await inside(shard, (i) => i.tokenChecks.forget(() => true));
  await commit(shard, "y");
  await until(() => known.length === 2, "asked again");
  expect(known).toEqual([{ subject: "ann", sid: "s1", used: true }, { subject: "ann", sid: "s1", used: false }]);
});

it("two sockets of one session: what the busy one sent counts, whichever of them asks", async () => {
  const shard = newShard();
  const token = session({ org: "a", sid: "s1" });
  const idle = await open(shard, token);
  const busy = await open(shard, token);
  await sub(idle, "l");
  await sub(busy, "l");
  const used: (boolean | undefined)[] = [];
  for (let period = 0; period < 5; period++) {
    // In the last one the client sends nothing.
    if (period < 4) add(busy, `m${period}`), await answer(busy, `m${period}`);
    await inside(shard, (i) => i.tokenChecks.forget(() => true));
    await pass(shard, "due");
    known = [];
    // Somebody else's commit reaches both, the idle one first.
    await commit(shard, `other${period}`);
    await until(async () => (await attachments(shard)).every((a) => a.renew! > 1), "renewed");
    expect(known).toHaveLength(1);
    used.push(known[0]!.used);
  }
  expect(used).toEqual([true, true, true, true, false]);
});

it("a check that failed does not lose what the client sent; the next one says it", async () => {
  const said: boolean[] = [];
  const checks = new TokenChecks(async (_token, { used }) => {
    said.push(used);
    if (said.length === 1) throw new Error("injected");
    return { subject: "ann", exp: Date.now() / 1000 + HOUR };
  });
  checks.limits.firstWaitMs = 5;
  checks.used("t");
  expect(await checks.insist("t", asker())).not.toBeNull();
  checks.forget(() => true);
  await checks.insist("t", asker());
  expect(said).toEqual([true, true, false]);
});

it("the tokens of sockets that are gone are not remembered as used", () => {
  const open = ["here"];
  const checks = new TokenChecks(async () => null, () => open);
  checks.used("here");
  for (let i = 0; i < 5_000; i++) checks.used(`gone${i}`);
  const { inUse } = checks as unknown as { inUse: Set<string> };
  expect(inUse.size).toBeLessThanOrEqual(1_001);
  expect(inUse.has("here")).toBe(true);
});

it("many sessions at once: so many calls at a time, and a failed one gives its place on", async () => {
  let [now, most] = [0, 0];
  const checks = new TokenChecks(async (token) => {
    most = Math.max(most, ++now);
    await sleep(5);
    now--;
    if (token === "t1") throw new Error("injected");
    return { subject: token };
  });
  checks.limits.concurrent = 3;
  const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => checks.early(`t${i}`, 0, asker())));
  expect(answers.map((x) => x?.identity?.subject ?? null)).toEqual(Array.from({ length: 12 }, (_, i) => (i === 1 ? null : `t${i}`)));
  expect(most).toBe(3);
});

describe("who is not asked about", () => {
  it("a hook that does not say `renews`: `exp` ends the token, and nothing is asked", async () => {
    renews = undefined;
    const shard = newShard();
    const c = await open(shard, session());
    await sub(c, "l");
    expect((await attachments(shard))[0]).not.toHaveProperty("renew");
    asked = [];
    for (const b of ["x", "y"]) {
      await commit(shard, b);
      await c.waitFor(is("patch"));
    }
    await inside(shard, (i, st) => {
      const ws = st.getWebSockets()[0]!;
      const att = ws.deserializeAttachment() as Attachment;
      i.saveAttachment(ws, { ...att, identity: { ...att.identity!, exp: 1 } });
    });
    await commit(shard, "z");
    await c.waitFor(is("authExpired"));
    expect(asked).toEqual([]);
  });

  it("a JWT", async () => {
    const shard = newShard();
    const token = `${btoa("{}")}.${btoa(JSON.stringify({ sub: "ann" }))}.x`;
    sessions.set(token, { claims: {}, ttl: HOUR });
    await open(shard, token);
    expect((await attachments(shard))[0]).not.toHaveProperty("renew");
  });
});

for (const frame of ["hello", "auth"] as const) {
  it(`a token in \`${frame}\` that cannot be checked: closed with 1013, not taken for an invalid one`, async () => {
    const shard = newShard();
    const c = await dial(shard);
    if (frame === "auth") await hello(c, "c1");
    down = true;
    const code = closing(c);
    c.send((frame === "hello" ? { t: "hello", clientId: "c1", protocol: 1, token: session() } : { t: "auth", token: session() }) as ClientMessage);
    expect(await code).toBe(1013);
    expect(c.frames).toEqual([expect.objectContaining({ t: "err", code: "auth_unavailable" })]);
  });

  describe(`frames behind the check of the token in \`${frame}\``, () => {
    /** A socket whose `hello` or `auth` is being checked, until `release`. `first`: the token that it was opened with. */
    async function checking({ first, then: token = session(), prepare }: { first?: string; then?: string; prepare?: (shard: string, c: Client) => Promise<void> } = {}) {
      const shard = newShard();
      const c = await dial(shard, first ? { token: first } : {});
      opened.push(c);
      const features = ["ident", "ephemeral"];
      if (frame === "auth") await hello(c, "c1", undefined, features);
      await prepare?.(shard, c);
      c.frames.length = 0;
      asked = [];
      const release = held();
      const again = () => c.send({ t: "auth", token } as ClientMessage);
      if (frame === "hello") c.send({ t: "hello", clientId: "c1", protocol: 1, token, features } as ClientMessage);
      else again();
      await until(() => asked.length === 1, "asked");
      return { shard, c, release, again };
    }

    /** The shard has `n` frames of some socket waiting: sent is not arrived. For as long as more of them come. */
    const arrived = async (shard: string, n: number) => {
      const now = () => inside(shard, (i, st) => Math.max(0, ...st.getWebSockets().map((ws) => (i as unknown as { waiting: WeakMap<WebSocket, { frames: number }> }).waiting.get(ws)?.frames ?? 0)));
      for (let last = await now(); last !== n; last = await now()) await until(async () => (await now()) !== last, `${n} waiting (${last} are)`, MANY);
    };
    /** `n` small frames that do nothing. */
    const idle = (c: Client, n: number) => {
      for (let i = 0; i < n; i++) c.send({ t: "unsub", qid: "none" } as ClientMessage);
    };

    it("4,096 wait in order, and run as who the token says", async () => {
      const { shard, c, release } = await checking();
      add(c, "first");
      idle(c, 4_094);
      add(c, "last");
      await arrived(shard, 4_096);
      release();
      expect(await answer(c, "last", MANY)).toMatchObject({ ok: true, value: "a" });
      expect(await wrote(shard)).toEqual(["first", "last"]);
    }, 2 * MANY);

    it("15 MiB wait, and one frame over 1 MiB is refused as ever: the socket goes on", async () => {
      const { shard, c, release } = await checking();
      add(c, "long", "x".repeat(1024 * 1024));
      const mids = Array.from({ length: 15 }, (_, i) => `m${i}`);
      for (const m of mids) add(c, m, m + "x".repeat(1_000_000));
      await arrived(shard, 16);
      release();
      expect(await answer(c, "m14", MANY)).toMatchObject({ ok: true, value: "a" });
      expect(c.frames.filter((m) => m.t === "err")).toEqual([expect.objectContaining({ code: "frame_too_large" })]);
      expect((await wrote(shard)).map((b) => String(b).slice(0, 3))).toEqual(mids.map((m) => `${m}x`.slice(0, 3)));
    }, 2 * MANY);

    for (const [what, fill] of [
      ["the 4,097th", (c: Client) => (add(c, "m0"), idle(c, 4_096))],
      ["over 16 MiB", (c: Client) => { for (let i = 0; i < 17; i++) add(c, `m${i}`, String(i).padStart(1_000_000, "x")); }],
    ] as const) {
      it(`${what}: closed with 1013, none ran and none is answered, nor what comes after`, async () => {
        const { shard, c, release } = await checking();
        const code = closing(c);
        fill(c);
        add(c, "late");
        expect(await code).toBe(1013);
        release();
        await sleep(20);
        expect(await wrote(shard)).toEqual([]);
        expect(c.frames).toEqual([]);
        expect(asked).toHaveLength(1);
      }, 2 * MANY);
    }

    it("an `auth` after another counts what waits, not what came since its own check began", async () => {
      const { c, release, again } = await checking();
      const code = closing(c);
      for (let i = 0; i < 200; i++) again();
      // One check ends and the next one begins: 199 still wait, and 3,897 more may.
      release();
      const next = held();
      await until(() => asked.length === 2, "the second check");
      idle(c, 3_898);
      expect(await code).toBe(1013);
      next();
    });

    /** Someone else in `room:1`, whom no revocation here reaches, and what the shard holds. */
    async function onlooker(shard: string) {
      const b = await open(shard, session({ org: "z" }));
      b.send({ t: "join", ch: "room:1" } as ClientMessage);
      await b.waitFor((m) => m.t === "joined");
      const holds = () =>
        inside(shard, (i, st) => {
          const s = i as unknown as { sockets: Map<string, unknown>; attachments: Map<string, unknown>; subs: Map<string, Map<string, unknown>>; eph: { counts(): { members: number } } };
          return { open: st.getWebSockets().length, sockets: s.sockets.size, attachments: s.attachments.size, subs: [...s.subs.values()].reduce((n, m) => n + m.size, 0), members: s.eph.counts().members };
        });
      return { b, holds };
    }
    const alone = { open: 1, sockets: 1, attachments: 1, subs: 0, members: 1 };
    /** A socket of `org: "a"` that asks to be of `org: "b"`, and behind the check a mutation and what registers something. */
    async function waits() {
      // (A frame of a token that the shard renews itself stops elsewhere, too.)
      renews = false;
      let room!: Awaited<ReturnType<typeof onlooker>>;
      const x = await checking({
        first: session({ org: "a" }),
        then: session({ org: "b" }),
        prepare: async (shard, c) => {
          room = await onlooker(shard);
          if (frame === "hello") return;
          c.send({ t: "join", ch: "room:1" } as ClientMessage);
          await c.waitFor((m) => m.t === "joined");
          await room.b.waitFor((m) => m.t === "members" && "join" in m);
        },
      });
      add(x.c, "m1");
      x.c.send({ t: "sub", qid: "q", fn: "app:list", args: {} });
      x.c.send({ t: "join", ch: "room:1" } as ClientMessage);
      x.c.send({ t: "auth", token: session({ org: "c" }) } as ClientMessage);
      add(x.c, "m2");
      await arrived(x.shard, 5);
      return { ...x, ...room };
    }
    /** Out of the room once if it was in it, and never in it again, not for a moment either: all that `b` was told by now. */
    const told = async (b: Client) => {
      b.send({ t: "q", qid: "now", fn: "app:org", args: {} });
      await b.waitFor(is("qres"));
      expect(b.frames.filter((m) => m.t === "members")).toEqual(frame === "auth" ? [expect.objectContaining({ leave: [expect.any(String)] })] : []);
    };

    it("the client leaves meanwhile: its mutations run as who the tokens say, and nothing is registered for it", async () => {
      const { shard, c, release, b, holds } = await waits();
      c.close();
      await until(async () => (await holds()).open === 1, "closed");
      lists = 0;
      release();
      await until(async () => (await wrote(shard)).length === 2, "both written");
      expect(await wrote(shard)).toEqual(["m1", "m2"]);
      expect(await holds()).toEqual(alone);
      await told(b);
      expect(lists).toBe(0); // (nor does its subscription's query run)
    });

    for (const [how, end] of [
      ["a revocation that closes it", (shard: string) => shardStub(shard).revokeSockets(shard, { claim: "org", value: "a" }, { forMs: 0, close: true })],
      ["the end of a wait for the catalog", (shard: string) => inside(shard, (i, st) => {
        const s = i as unknown as { closeHolder(ws: WebSocket): void };
        for (const ws of st.getWebSockets()) if ((ws.deserializeAttachment() as Attachment).identity?.claims?.org === "a") s.closeHolder(ws);
      })],
    ] as const) {
      it(`${how}, meanwhile: nothing that waited runs`, async () => {
        const { shard, c, release, b, holds } = await waits();
        const code = closing(c);
        await end(shard);
        // (Before the client has answered the close.)
        release();
        expect(await code).toBe(how.startsWith("a rev") ? 4401 : 1013);
        await sleep(30);
        expect(await wrote(shard)).toEqual([]);
        expect(await holds()).toEqual(alone);
        await told(b);
        // (The second token is not even asked about.)
        expect(asked).toHaveLength(1);
      });
    }
  });
}

for (const [how, close] of [
  ["a revocation that is not remembered", (i: Shard, shard: string) => i.revokeSockets(shard, { claim: "org", value: "a" }, { forMs: 0, close: true })],
  ["the end of a wait for the catalog", (i: Shard, _shard: string, ws: WebSocket) => (i as unknown as { closeHolder(ws: WebSocket): void }).closeHolder(ws)],
] as const) {
  it(`closed by ${how}: an instance that knows only what is stored runs nothing of that socket either`, async () => {
    const shard = newShard();
    const c = await open(shard, session());
    add(c, "before");
    expect(await answer(c, "before")).toMatchObject({ ok: true });
    await inside(shard, async (inst, st) => {
      const i = inst as unknown as Shard;
      const { cut, waiting, wsAttachment } = inst as unknown as Record<"cut" | "waiting" | "wsAttachment", WeakSet<WebSocket>>;
      const ws = st.getWebSockets()[0]!;
      await close(i, shard, ws);
      expect(ws.deserializeAttachment()).toMatchObject({ hello: false, identity: null });
      // What an eviction forgets.
      for (const m of [cut, waiting, wsAttachment]) m.delete(ws);
      await i.webSocketMessage(ws, JSON.stringify({ t: "mut", mid: "after", fn: "app:add", args: { body: "after" } }));
    });
    await commit(shard, "another's"); // (what was queued before it would be written before it)
    expect(await wrote(shard)).toEqual(["before", "another's"]);
  });
}

it("a mutation whose client left before its ended identity was renewed is not run: the client sends it again, and it runs once", async () => {
  const shard = newShard();
  const token = session();
  const c = await open(shard, token);
  await pass(shard, "end");
  await inside(shard, async (inst, st) => {
    const i = inst as unknown as Shard;
    const ws = st.getWebSockets()[0]!;
    // Behind another frame, so that the close comes before its turn.
    const frames = ["m1", "m2"].map((mid) => i.webSocketMessage(ws, JSON.stringify({ t: "mut", mid, fn: "app:add", args: { body: mid } })));
    await i.webSocketClose(ws, 1000, "");
    await Promise.all(frames);
  });
  expect(await wrote(shard)).toEqual([]);
  c.close();
  const again = await open(shard, token);
  for (const mid of ["m1", "m2"]) {
    add(again, mid);
    expect(await answer(again, mid)).toMatchObject({ ok: true });
  }
  expect(await wrote(shard)).toEqual(["m1", "m2"]);
});

it("over 32 MiB waiting in the whole shard: a socket with more than 1 MiB of it is closed with 1013, one with less goes on", async () => {
  const shard = newShard();
  const [a, b, c, d] = [await open(shard, session()), await open(shard, session()), await open(shard, session()), await open(shard, session())];
  const all = [a, b, c, d];
  const waiting = (n: number) => until(() => inside(shard, (i) => (i as unknown as { waitingBytes: number }).waitingBytes >= n), `${n} waiting`);
  asked = [];
  const release = held();
  for (const x of all) x.send({ t: "auth", token: session({ org: "b" }) } as ClientMessage);
  await until(() => asked.length === 4, "asked");
  const mb = "x".repeat(1_000_000);
  for (const x of [a, b]) for (let i = 0; i < 16; i++) add(x, `m${i}`, mb);
  await waiting(32_000_000);
  const closed = closing(c);
  add(c, "c0", mb);
  add(c, "c1", mb);
  expect(await closed).toBe(1013);
  await waiting(33_000_000);
  add(d, "d0", mb);
  add(d, "d1", "small");
  await waiting(34_000_000);
  release();
  expect(await answer(d, "d1")).toMatchObject({ ok: true, value: "b" });
  for (const x of [a, b]) expect(await answer(x, "m15")).toMatchObject({ ok: true });
  expect(await inside(shard, (i, st) => [(i as unknown as { waitingBytes: number }).waitingBytes, st.storage.sql.exec("SELECT count(*) AS n FROM notes").one().n])).toEqual([0, 34]);
});

it("frames that wait for nothing but their turn are not counted: 600 at once run", async () => {
  const shard = newShard();
  const c = await open(shard, session());
  const mids = Array.from({ length: 600 }, (_, i) => `m${i}`);
  for (const m of mids) add(c, m);
  expect(await answer(c, "m599", MANY)).toMatchObject({ ok: true });
  expect(await wrote(shard)).toEqual(mids);
}, 2 * MANY);

it("600 frames of 2 KB behind one whose turn takes long wait, and are not counted: the socket stays open and all of them run", async () => {
  const shard = newShard();
  const c = await open(shard, session());
  asked = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await inside(shard, (i) => {
    const x = i as unknown as { handleMessage(ws: WebSocket, data: string): Promise<void> };
    const handle = x.handleMessage.bind(x);
    x.handleMessage = async (ws, data) => {
      if (data.includes('"first"')) await held;
      return handle(ws, data);
    };
  });
  let closed = 0;
  void closing(c).then((code) => (closed = code));
  add(c, "first");
  const mids = Array.from({ length: 600 }, (_, i) => `m${i}`);
  for (const m of mids) add(c, m, m.padEnd(2_000, "."));
  // More than may wait behind a renewal, by their number (256) and by their size (1 MiB).
  const waits = () => inside(shard, (i, st) => (i as unknown as { waiting: WeakMap<WebSocket, { frames: number; bytes: number }> }).waiting.get(st.getWebSockets()[0]!));
  await until(async () => closed > 0 || (await waits())?.frames === 600, "600 waiting", MANY);
  expect(closed).toBe(0);
  expect((await waits())!.bytes).toBeGreaterThan(1024 * 1024);
  expect(await wrote(shard)).toEqual([]);
  release();
  expect(await answer(c, "m599", MANY)).toMatchObject({ ok: true });
  expect((await wrote(shard)).map((b) => String(b).replace(/\.+$/, ""))).toEqual(["first", ...mids]);
  // No check of a token: they waited for their turn and nothing else.
  expect(asked).toEqual([]);
}, 2 * MANY);
