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
const args = { s: v.string() };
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
    app: defineApp({}),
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
const REFUSED = { t: "err", code: "unauthenticated", message: expect.stringMatching(/claims are too large/) };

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

  it("at every size around the limits: whole or refused, and with room for a later `hold`", async () => {
    await inside(newShard(), (i) => {
      const save = (i as unknown as { saveAttachment(ws: WebSocket, att: Attachment, signsIn?: boolean): boolean }).saveAttachment.bind(i);
      for (const [char, from, to] of [["x", 15_600, 16_100], [WIDE, 7_900, 8_200]] as const) {
        const seen = new Set<boolean>();
        for (let n = from; n <= to; n++) {
          const ws = new WebSocketPair()[1];
          const att: Attachment = { sid: "s", clientId: "c", hello: true, identity: { subject: "eve", claims: claimsOf(n, char) }, token: "t".repeat(n) };
          const ok = save(ws, att, true);
          seen.add(ok);
          if (!ok) expect(ws.deserializeAttachment()).toBeNull();
          else {
            save(ws, { ...(ws.deserializeAttachment() as Attachment), hold: Date.now() });
            const kept = ws.deserializeAttachment() as Attachment;
            expect(kept.identity).toEqual(att.identity);
            expect(kept.hold).toBeGreaterThan(0);
          }
        }
        expect([...seen]).toEqual([true, false]);
      }
    });
  });

  it("a socket kept by an older runtime with its claims cut off is closed at the wake; one without claims of its own stays", async () => {
    const shard = newShard();
    const cut = await connect(shard);
    await hello(cut, "cut", tokenOf({ subject: "eve", claims: { banned: true } }));
    const none = await connect(shard);
    await hello(none, "none", tokenOf({ subject: "ann" }));
    const out = await connect(shard);
    await hello(out, "out");
    await inside(shard, (_i, st) => {
      for (const ws of st.getWebSockets()) {
        const att = ws.deserializeAttachment() as Attachment;
        if (att.clientId !== "cut") continue;
        const { claims: _drop, ...identity } = att.identity!;
        ws.serializeAttachment({ ...att, identity });
      }
    });
    await evictDurableObject(shardStub(shard));
    const closed = new Promise<number>((r) => cut.ws.addEventListener("close", (e) => r(e.code)));
    cut.send({ t: "mut", mid: "x", fn: "app:write", args: { s: shard } } as ClientMessage);
    expect(await closed).toBe(4401);
    expect(await ask(none, shard)).toBe("ann");
    expect(await ask(out, shard)).toBeNull();
    expect((ran.get(shard) ?? []).filter((i) => i?.subject === "eve")).toEqual([]);
    expect(await inside(shard, (_i, st) => st.storage.sql.exec("SELECT who FROM wrote").toArray())).toEqual([]);
    none.close();
    out.close();
  });
});
