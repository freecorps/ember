// #541: a socket's identity lives in its attachment (16 KB). It is there whole or the socket has none: a check that
// denies on a claim (`if (identity.claims.banned) throw`) must never run on an identity that lost its claims.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineApp, defineSchema, defineTable, mutation, query, v } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import type { Identity } from "../src/engine-types.ts";
import { connect, hello, is, shardStub, sleep, type Client } from "./helpers.ts";
import type { Attachment, Shard } from "../src/shard.ts";
import type { ClientMessage, ServerMessage } from "../src/protocol.ts";
import { config } from "./worker.ts";

/** Every identity a handler ran with, by shard. */
const ran = new Map<string, Array<Identity | null>>();
type Ctx = { auth: { getUserIdentity(): Identity | null }; db: { insert(t: string, d: unknown): unknown } };
const run = (ctx: unknown, s: string) => {
  const identity = (ctx as Ctx).auth.getUserIdentity();
  ran.set(s, [...(ran.get(s) ?? []), identity]);
  if (identity?.claims?.banned) throw new Error("banned");
  return identity ? identity.subject : null;
};
const args = { s: v.string(), pad: v.optional(v.string()) };
const write = (ctx: unknown, s: string) => {
  const who = run(ctx, s);
  (ctx as Ctx).db.insert("wrote", { who: who ?? "" });
  return who;
};
const functions = {
  app: {
    who: query({ args, handler: (ctx, a) => run(ctx, a.s) }),
    write: mutation({ args, handler: (ctx, a) => write(ctx, a.s) }),
    pay: mutation({ sensitive: true, args, handler: (ctx, a) => write(ctx, a.s) }),
  },
};

/** Tokens as an app's own hook may take them: opaque, so the claims can be larger than a token may be (16,384). */
const known = new Map<string, Identity>();
/** A token of `identity`. `pad`: how much longer than a short one. */
const tokenOf = (identity: Identity, pad = 0) => {
  const token = `T${known.size}${"t".repeat(pad)}`;
  known.set(token, identity);
  return token;
};
const claimsOf = (n: number, char = "x") => ({ banned: true, pad: char.repeat(n) });
const WIDE = "漢"; // two bytes in a structured clone, one character of JSON

beforeAll(() => {
  const { crons: _c, triggers: _t, ...base } = config;
  setEmberConfig({
    ...base,
    app: defineApp({
      channels: {
        "room:*": {
          authorize: (identity, { shard }) => {
            ran.set(shard, [...(ran.get(shard) ?? []), identity as Identity | null]);
            return !identity?.claims?.banned;
          },
        },
      },
    }),
    schema: defineSchema({ tables: { wrote: defineTable({ who: v.string() }) } }),
    functions,
    auth: { verify: (token: string) => known.get(token) ?? null },
  } as never);
});
afterAll(() => setEmberConfig(config));
const logged = vi.spyOn(console, "error").mockImplementation(() => {});
beforeEach(() => void logged.mockClear());

let shards = 0;
const newShard = () => `whole:${++shards}`;
const inside = <T>(shard: string, f: (i: Shard, st: DurableObjectState) => T | Promise<T>) => runInDurableObject(shardStub(shard), (i: Shard, st) => f(i, st));
const attachments = (shard: string) => inside(shard, (_i, st) => st.getWebSockets().map((ws) => ws.deserializeAttachment() as Attachment));
let ids = 0;
async function ask(c: Client, shard: string) {
  const qid = `q${++ids}`;
  c.send({ t: "q", qid, fn: "app:who", args: { s: shard } });
  const r = await c.waitFor<Extract<ServerMessage, { t: "qres" }>>(is("qres", (m) => m.qid === qid));
  return r.ok ? r.value : r.error.message;
}
async function mutate(c: Client, shard: string, fn = "app:write") {
  const mid = `m${++ids}`;
  c.send({ t: "mut", mid, fn, args: { s: shard } } as ClientMessage);
  const r = await c.waitFor<Extract<ServerMessage, { t: "mres" }>>(is("mres", (m) => m.mid === mid));
  return r.ok ? r.value : r.error;
}
/** Every handler ran with the whole identity, or with none. */
const onlyWhole = (shard: string, identity: Identity) => {
  for (const i of ran.get(shard) ?? []) if (i !== null) expect(Object.keys(i.claims ?? {}).sort()).toEqual(Object.keys(identity.claims ?? {}).sort());
};
const REFUSED = { t: "err", code: "unauthenticated", message: expect.stringMatching(/does not fit in this WebSocket: its claims and the channels/) };

/** The attachment of the socket `clientId` as an older runtime may have left it. */
const older = (shard: string, clientId: string, f: (att: Attachment) => object) =>
  inside(shard, (_i, st) => {
    for (const ws of st.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.clientId === clientId) ws.serializeAttachment(f(att));
    }
  });
/** Its identity without the claims, as that runtime cut them off. */
const cutClaims = (att: Attachment): Attachment => {
  const { claims: _drop, ...identity } = att.identity!;
  return { ...att, identity };
};
const closing = (c: Client) => new Promise<number>((r) => c.ws.addEventListener("close", (e) => r(e.code)));
const wrote = (shard: string) => inside(shard, (_i, st) => st.storage.sql.exec("SELECT who FROM wrote").toArray().map((x) => x.who));

describe("a socket's identity is whole, or it has none (#541)", () => {
  for (const [what, claims, pad] of [
    ["whose token leaves no room", claimsOf(9_000), 8_000],
    ["just under the limit", claimsOf(15_500), 500],
    ["outside Latin-1", claimsOf(7_000, WIDE), 3_000],
  ] as const) {
    it(`claims ${what}: kept, and the token goes; the same after a hibernation`, async () => {
      const shard = newShard();
      const identity = { subject: "eve", claims };
      const c = await connect(shard);
      await hello(c, "c1", tokenOf(identity, pad));
      for (const wake of [false, true]) {
        if (wake) await evictDurableObject(shardStub(shard));
        expect(await ask(c, shard)).toBe("banned");
        expect(await mutate(c, shard)).toMatchObject({ message: "banned" });
        // Its session cannot be checked again: refused, not run.
        expect(await mutate(c, shard, "app:pay")).toMatchObject({ code: "reauth_required", message: expect.stringMatching(/over HTTP/) });
      }
      expect(await attachments(shard)).toMatchObject([{ identity }]);
      onlyWhole(shard, identity);
      // A revocation by claim reaches it.
      expect(await shardStub(shard).revokeSockets(shard, { claim: "pad", value: claims.pad })).toEqual({ sockets: 1 });
      c.close();
    });
  }

  for (const [what, claims] of [
    ["too large", claimsOf(17_000)],
    ["too large only for the platform (outside Latin-1)", claimsOf(9_000, WIDE)],
  ] as const) {
    it(`claims ${what}: \`hello\` is refused before \`ready\`, and the socket is anonymous, also after a hibernation`, async () => {
      const shard = newShard();
      const c = await connect(shard);
      await hello(c, "c1", tokenOf({ subject: "eve", claims }));
      expect(c.raw.map((m) => JSON.parse(m))).toMatchObject([REFUSED, { t: "ready" }]);
      expect(await ask(c, shard)).toBeNull();
      await evictDurableObject(shardStub(shard));
      expect(await ask(c, shard)).toBeNull();
      expect(ran.get(shard)).toEqual([null, null]);
      expect(await attachments(shard)).toMatchObject([{ identity: null }]);
      expect((await attachments(shard))[0]).not.toHaveProperty("token");
      expect(logged.mock.calls.flat().join()).toMatch(/identity is refused/);
      expect(logged.mock.calls.flat().join()).not.toMatch(/eve/);
      c.close();
    });
  }

  it("an upgrade that names its identity (the Worker verified it): 401 when it does not fit, whole when it does", async () => {
    const shard = newShard();
    const upgrade = (n: number) => {
      const identity = { subject: "eve", claims: claimsOf(n) };
      return shardStub(shard).fetch("http://ember/ws", { headers: { Upgrade: "websocket", "x-ember-shard": shard, "x-ember-identity": JSON.stringify(identity), "x-ember-token": tokenOf(identity, 8_000) } });
    };
    const refused = await upgrade(17_000);
    expect([refused.status, await refused.text()]).toEqual([401, REFUSED.message]);
    expect(await attachments(shard)).toEqual([]);
    const { webSocket } = await upgrade(9_000);
    webSocket!.accept();
    expect(await attachments(shard)).toMatchObject([{ identity: { subject: "eve", claims: claimsOf(9_000) } }]);
    webSocket!.close();
  });

  it("`auth` that does not fit: told, closed, and nothing sent after it runs, under neither identity", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "ann", claims: {} }), ["batch"]);
    expect(await mutate(c, shard)).toBe("ann");
    const closed = new Promise<number>((r) => c.ws.addEventListener("close", (e) => r(e.code)));
    c.send(JSON.stringify([
      { t: "auth", token: tokenOf({ subject: "eve", claims: claimsOf(17_000) }) },
      { t: "mut", mid: "after", fn: "app:write", args: { s: shard } },
    ]));
    expect(await closed).toBe(4401);
    expect(c.frames.at(-1)).toMatchObject(REFUSED);
    await sleep(100);
    expect(await inside(shard, (_i, st) => st.storage.sql.exec("SELECT who FROM wrote").toArray())).toEqual([{ who: "ann" }]);
    expect(ran.get(shard)).toHaveLength(1);
  });

  it("acknowledged mids give way before the token", async () => {
    const shard = newShard();
    const identity = { subject: "ann", claims: { pad: "x".repeat(6_000) } };
    const c = await connect(shard);
    await hello(c, "c1", tokenOf(identity, 9_000), ["ack"]);
    const mids = Array.from({ length: 100 }, (_, k) => `${"m".repeat(40)}${k}`);
    for (const mid of mids) c.send({ t: "mut", mid, fn: "app:write", args: { s: shard } } as ClientMessage);
    await c.waitFor(is("mres", (m) => m.mid === mids.at(-1)));
    c.send({ t: "ack", mids });
    expect(await ask(c, shard)).toBe("ann");
    expect(await attachments(shard)).toMatchObject([{ identity, token: expect.any(String) }]);
    expect(await mutate(c, shard, "app:pay")).toBe("ann");
    onlyWhole(shard, identity);
    c.close();
  });

  it("at every size around the limits: whole or refused, and with room for a later `hold` and `exp`", async () => {
    await inside(newShard(), (i) => {
      const save = (i as unknown as { saveAttachment(ws: WebSocket, att: Attachment): boolean }).saveAttachment.bind(i);
      for (const [char, from, to] of [["x", 15_600, 16_100], [WIDE, 7_900, 8_200]] as const) {
        const seen = new Set<boolean>();
        for (let n = from; n <= to; n++) {
          const ws = new WebSocketPair()[1];
          const att: Attachment = { sid: "s", clientId: "c", hello: true, identity: { subject: "eve", claims: claimsOf(n, char) }, token: "t".repeat(n) };
          const ok = save(ws, att);
          seen.add(ok);
          if (!ok) {
            expect(ws.deserializeAttachment()).toBeNull();
            continue;
          }
          const stored = ws.deserializeAttachment() as Attachment;
          expect(save(ws, { ...stored, hold: Date.now() }), `${char} ${n} hold`).toBe(true);
          expect(save(ws, { ...stored, hold: Date.now(), identity: { ...stored.identity!, exp: 0 } }), `${char} ${n} exp`).toBe(true);
          expect((ws.deserializeAttachment() as Attachment).identity).toEqual({ ...att.identity, exp: 0 });
        }
        expect([...seen]).toEqual([true, false]);
      }
    });
  });

  it("a frame whose subscriptions do not fit for the platform: they go to rows, and what follows in the batch runs as it should", async () => {
    for (const n of [7_000, 7_900]) {
      const shard = newShard();
      const c = await connect(shard);
      await hello(c, "c1", tokenOf({ subject: "ann", claims: { pad: WIDE.repeat(n) } }, n === 7_000 ? 3_000 : 0), ["batch"]);
      c.send(JSON.stringify([
        { t: "sub", qid: "s", fn: "app:who", args: { s: shard, pad: "a".repeat(2_400) } },
        { t: "auth", token: tokenOf({ subject: "bob", claims: {} }) },
        { t: "mut", mid: "m", fn: "app:write", args: { s: shard } },
      ]));
      expect(await c.waitFor(is("mres"))).toMatchObject({ ok: true, value: "bob" });
      expect(await wrote(shard)).toEqual(["bob"]);
      expect(c.raw.filter((x) => x.includes('"err"'))).toEqual([]);
      // In one store: the shard finds it after a wake.
      await evictDurableObject(shardStub(shard));
      expect((await shardStub(shard).inspect()).stats.rebuiltSubs).toBe(1);
      c.close();
    }
  });

  it("a subscription recorded beside claims that leave it no room is a row", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "ann", claims: { pad: WIDE.repeat(7_900) } }));
    c.send({ t: "sub", qid: "s", fn: "app:who", args: { s: shard, pad: "a".repeat(2_400) } } as ClientMessage);
    await c.waitFor(is("snap"));
    expect(await ask(c, shard)).toBe("ann");
    expect(await inside(shard, (_i, st) => st.storage.sql.exec("SELECT count(*) AS n FROM _ember_subs").one().n)).toBe(1);
    c.close();
  });

  it("a channel never takes the token's room, nor the room a revocation needs", async () => {
    for (const [n, pad] of [[7_900, 0], [7_850, 100]] as const) {
      const shard = newShard();
      const c = await connect(shard);
      await hello(c, "c1", tokenOf({ subject: "ann", claims: { pad: WIDE.repeat(n) } }, pad), ["ephemeral"]);
      const token = (await attachments(shard))[0]!.token;
      const answers = new Set<string>();
      for (let size = 500; size >= 380; size -= 3) {
        c.send({ t: "join", ch: "room:a", state: "s".repeat(size) } as ClientMessage);
        const a = await c.waitFor<ServerMessage & { code?: string }>((m) => m.t === "joined" || m.t === "left" || (m.t === "err" && "ch" in m));
        answers.add(a.t);
        if (a.t !== "joined") expect(a.code).toMatch(/too_large|rate_limited/);
        if (a.code === "rate_limited") await sleep(60);
        expect((await attachments(shard))[0]!.token).toBe(token);
        if (a.t === "joined") break;
      }
      expect(answers.has("left")).toBe(true);
      expect(await shardStub(shard).revokeSockets(shard, { subject: "ann" })).toEqual({ sockets: 1 });
      expect(await mutate(c, shard)).toMatchObject({ code: "auth_expired" });
      expect(await wrote(shard)).toEqual([]);
      c.close();
    }
  });

  it("a member state as long as the one before, but wider in the platform's encoding, is refused: the socket stays", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "ann", claims: { pad: WIDE.repeat(7_800) } }, 100), ["ephemeral"]);
    const token = (await attachments(shard))[0]!.token;
    const join = async (state: string) => {
      c.send({ t: "join", ch: "room:a", state } as ClientMessage);
      return c.waitFor<ServerMessage>((m) => m.t === "joined" || m.t === "left" || m.t === "err");
    };
    expect(await join("s".repeat(370))).toMatchObject({ t: "joined" });
    expect(await join(WIDE.repeat(370))).toMatchObject({ ch: "room:a", code: "too_large" });
    // What it had is kept, and leaving still works.
    expect((await attachments(shard))[0]).toMatchObject({ token, eph: { ch: [["room:a", JSON.stringify("s".repeat(370))]] } });
    c.send({ t: "leave", ch: "room:a" } as ClientMessage);
    expect(await join("t")).toMatchObject({ t: "joined" });
    c.close();
  });

  it("a revocation reaches every socket, and closes one whose mark cannot be kept", async () => {
    const shard = newShard();
    const all: Client[] = [];
    for (const id of ["a", "full", "z"]) {
      const c = await connect(shard);
      await hello(c, id, tokenOf({ subject: "ann", claims: {} }));
      all.push(c);
    }
    // An older runtime filled it to the last byte.
    await older(shard, "full", (att) => ({ ...att, identity: { subject: "ann", claims: { pad: WIDE.repeat(8_100) } }, token: undefined, x: "" }));
    await inside(shard, (_i, st) => {
      const ws = st.getWebSockets().find((w) => (w.deserializeAttachment() as Attachment).clientId === "full")!;
      const att = ws.deserializeAttachment() as object;
      let x = "";
      try {
        for (;;) ws.serializeAttachment({ ...att, x: (x += "x") });
      } catch {
        // full
      }
    });
    await evictDurableObject(shardStub(shard));
    const closed = closing(all[1]!);
    expect(await shardStub(shard).revokeSockets(shard, { subject: "ann" })).toEqual({ sockets: 3 });
    expect(await closed).toBe(4401);
    for (const c of [all[0]!, all[2]!]) expect(await mutate(c, shard)).toMatchObject({ code: "auth_expired" });
    expect(await wrote(shard)).toEqual([]);
    for (const c of all) c.close();
  });

  it("an identity refused for its channels: the message names them, and the log too", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "ann", claims: {} }), ["ephemeral"]);
    for (let k = 0; k < 8; k++) {
      c.send({ t: "join", ch: `room:${k}`, state: "s".repeat(500) } as ClientMessage);
      await c.waitFor(is("joined"));
    }
    const closed = closing(c);
    c.send({ t: "auth", token: tokenOf({ subject: "ann", claims: { pad: "x".repeat(13_000) } }) });
    expect(await closed).toBe(4401);
    expect(c.frames.at(-1)).toMatchObject({ code: "unauthenticated", message: expect.stringMatching(/channels/) });
    expect(logged.mock.calls.flat().join()).toMatch(/beside the \d+ of its channels/);
  });

  it("frames behind a refused `auth` run nothing, not even as anonymous, and the attachment says so too", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "ann", claims: {} }), ["batch"]);
    let stored: Attachment | undefined;
    await inside(shard, (i, st) => {
      const x = i as unknown as { closeNow(ws: WebSocket, code: number, reason: string): void };
      const close = x.closeNow.bind(i);
      x.closeNow = (ws, code, reason) => ((stored = st.getWebSockets()[0]!.deserializeAttachment() as Attachment), close(ws, code, reason));
    });
    const closed = closing(c);
    c.send(JSON.stringify([
      { t: "auth", token: tokenOf({ subject: "eve", claims: claimsOf(17_000) }) },
      { t: "q", qid: "q", fn: "app:who", args: { s: shard } },
      { t: "sub", qid: "s", fn: "app:who", args: { s: shard } },
      { t: "mut", mid: "m", fn: "app:write", args: { s: shard } },
    ]));
    expect(await closed).toBe(4401);
    await sleep(100);
    expect(ran.get(shard)).toBeUndefined();
    expect(stored).toMatchObject({ identity: null, hello: false });
  });

  for (const [what, exp] of [["", undefined], [", even expired", 1]] as const) {
    it(`a socket kept by an older runtime with its claims cut off${what} is closed at the wake, and its subscription gives nobody a value`, async () => {
      const shard = newShard();
      const eve = { subject: "eve", claims: { banned: true } };
      const [cut, second] = [await connect(shard), await connect(shard)];
      for (const [c, id] of [[cut, "cut"], [second, "second"]] as const) {
        await hello(c, id, tokenOf(eve));
        c.send({ t: "sub", qid: "s", fn: "app:who", args: { s: shard } } as ClientMessage);
        await c.waitFor(is("err", (m) => m.qid === "s"));
        await older(shard, id, (att) => {
          const a = cutClaims(att);
          return exp ? { ...a, identity: { ...a.identity, exp } } : a;
        });
      }
      const none = await connect(shard);
      await hello(none, "none", tokenOf({ subject: "ann" }));
      const out = await connect(shard);
      await hello(out, "out");
      await evictDurableObject(shardStub(shard));
      ran.delete(shard);
      const closed = Promise.all([closing(cut), closing(second)]);
      cut.send({ t: "mut", mid: "x", fn: "app:write", args: { s: shard } } as ClientMessage);
      expect(await closed).toEqual([4401, 4401]);
      // A commit wakes every subscription; the user signs in again, and subscribes to the same query.
      expect(await mutate(out, shard)).toBeNull();
      const again = await connect(shard);
      await hello(again, "again", tokenOf(eve));
      again.send({ t: "sub", qid: "s", fn: "app:who", args: { s: shard } } as ClientMessage);
      expect(await again.waitFor((m) => (m.t === "snap" || m.t === "err") && m.qid === "s")).toMatchObject({ t: "err", message: "banned" });
      // One whose hook gave no claims stays.
      expect(await ask(none, shard)).toBe("ann");
      for (const i of ran.get(shard)!) if (i?.subject === "eve") expect(i.claims).toEqual({ banned: true });
      expect(await wrote(shard)).toEqual([""]);
      for (const c of [none, out, again]) c.close();
    });
  }

  it("a rollback in between: claims that the older runtime cut are known as cut, whatever the attachment said before", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "eve" }));
    // The older runtime's `auth`: what the attachment held, with the new identity cut.
    await older(shard, "c1", (att) => cutClaims({ ...att, identity: { subject: "eve", claims: { banned: true } } }));
    await evictDurableObject(shardStub(shard));
    const closed = closing(c);
    c.send({ t: "q", qid: "q", fn: "app:who", args: { s: shard } });
    expect(await closed).toBe(4401);
    expect(ran.get(shard)).toBeUndefined();
  });

  it("a shard that wakes read-only closes such a socket too: it joins nothing, and is not taken for whole later", async () => {
    const shard = newShard();
    const c = await connect(shard);
    await hello(c, "c1", tokenOf({ subject: "eve", claims: { banned: true } }), ["ephemeral"]);
    await older(shard, "c1", cutClaims);
    const version = (v?: string) =>
      inside(shard, (_i, st) => {
        const was = String(st.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'").one().v);
        if (v !== undefined) st.storage.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'rt_schema'", v);
        return was;
      });
    const was = await version();
    await version("999");
    await evictDurableObject(shardStub(shard));
    const closed = closing(c);
    c.send({ t: "join", ch: "room:a" } as ClientMessage);
    expect(await closed).toBe(4401);
    expect(await inside(shard, (i) => (i as unknown as { readOnlyStop: unknown }).readOnlyStop)).toBeTruthy();
    expect(ran.get(shard)).toBeUndefined();
    await version(was);
  });
});
