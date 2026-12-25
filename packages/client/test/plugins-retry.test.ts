// A plugin's `retry` (plugins.ts) and a plugin mutation's place in the order, as the second security re-check of PR 10
// probed them (P1–P3) and CodeRabbit asked: `retry` hears only the server's refusal of a call's only send, never a
// client-side drop; a retry re-queues only as the identity the call was made as, and `discardPending` cancels one in
// flight; a call that fails after its turn (the encoder refuses its args) still releases the order.
import { describe, expect, it } from "vitest";
import { anyApi, composePlugins, FUNCTION_SHARD, makeFunctionReference, type ClientPlugin, type FunctionReference } from "../src/index.ts";
import { FakeFunctionError } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const api = anyApi as unknown as {
  messages: {
    list: FunctionReference<"query", "public", { channel: string }, string[]>;
    post: FunctionReference<"mutation", "public", { channel: string; body: string }, string>;
  };
};

/** `messages:post` refuses the body "taken" (and any body already stored) with `DocumentExists`. */
function srv() {
  const ran: Array<{ body: unknown; who: unknown }> = [];
  const s = messagesServer({
    // Opaque tokens `user:<sub>`, and JWTs (`jwt` below) of their `sub`.
    verify: (t) => ({ subject: t.startsWith("user:") ? t.slice(5) : t.split(".x")[1]! }),
    mutations: {
      "messages:post": (db, { channel, body }, ctx) => {
        ran.push({ body, who: ctx.identity?.subject ?? null });
        if (body === "taken" || db.where("messages", "body", body).length) throw new FakeFunctionError("DocumentExists", "insert(): taken");
        return db.insert("messages", { channel, body });
      },
    },
  });
  return { s, ran };
}

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
/** An unsigned JWT for `sub` (the fake server reads the subject after `.x`). */
const jwt = (sub: string) => `${b64({ alg: "none" })}.${b64({ sub, iss: "t", exp: Math.floor(Date.now() / 1000) + 3600 })}.x${sub}`;
const settle = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e: { code?: string; message?: string }) => ({ err: e.code ?? e.message }));
const code = (e: unknown) => (e as { code?: unknown }).code;

/** A reference routed by `spec` (as generated code tags a sharded function). */
function routed<F>(name: string, spec: { kind: string; fromClaim?: string; fromArg?: string }): F {
  const ref = makeFunctionReference(name) as unknown as Record<symbol, unknown>;
  ref[FUNCTION_SHARD] = spec;
  return ref as unknown as F;
}

/** `notes:add` records the shard it ran in and refuses the body "taken" with `DocumentExists`. */
function shardSrv() {
  const ran: Array<{ body: unknown; shard: string }> = [];
  const s = messagesServer({
    verify: (t) => {
      const p = JSON.parse(atob(t.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub: string; org: string };
      return { subject: p.sub, claims: { org: p.org } };
    },
    mutations: {
      "notes:add": (db, { body }, ctx) => {
        ran.push({ body, shard: ctx.shard });
        if (body === "taken") throw new FakeFunctionError("DocumentExists", "insert(): taken");
        return db.insert("notes", { body });
      },
    },
  });
  return { s, ran };
}

describe("plugins: the very args object", () => {
  /** A plugin that knows its args by the object: what `mutationArgs` got, with what the call asked for. */
  function marking() {
    const mine = new WeakSet<object>();
    const got: Array<{ mine: boolean; args: Record<string, unknown> }> = [];
    const own = <T extends object>(a: T): T => (mine.add(a), a);
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (args) => (got.push({ mine: mine.has(args), args }), { wireArgs: args }),
      ownsArgs: (a) => mine.has(a),
      retry: (m) => (m.args.body === "taken" ? Promise.resolve(own({ ...m.args, body: "fresh" })) : undefined),
    };
    return { plugin, got, own };
  }

  it("what `retry` gives reaches `mutationArgs` as that object; the app's args as a copy", async () => {
    const { s } = srv();
    const { plugin, got } = marking();
    const client = makeClient(s, { plugins: [plugin] });
    const args = { channel: "c", body: "taken" };
    expect(await settle(client.mutation(api.messages.post, args))).toMatchObject({ ok: expect.any(String) });
    expect(got.map((g) => [g.args.body, g.mine])).toEqual([["taken", false], ["fresh", true]]);
    expect(got[0]!.args).not.toBe(args);
    client.close();
  });

  for (const composed of [false, true]) {
    it(`args that ${composed ? "one of several plugins" : "the plugin"} made and the app sends: that object, also when the call waits for the token`, async () => {
      const { s } = srv();
      const { plugin, got, own } = marking();
      const plugins = [composed ? composePlugins({ name: "other" }, plugin) : plugin];
      const client = makeClient(s, { plugins });
      const now = own({ channel: "c", body: "now" });
      await client.mutation(api.messages.post, now);
      expect(got[0]!.args).toBe(now);
      client.close();

      const shards = shardSrv();
      const add = routed<FunctionReference<"mutation", "public", { body: string }, string>>("notes:add", { kind: "org", fromClaim: "org" });
      const waiting = makeClient(shards.s, { plugins, defaultShard: undefined as never, auth: () => tick(5).then(() => `${b64({ alg: "none" })}.${b64({ sub: "ana", org: "a" })}.x`) });
      const later = own({ body: "later" });
      await waiting.mutation(add, later);
      expect(got[1]!.args).toBe(later);
      waiting.close();
    });
  }
});

describe("plugins: retry", () => {
  it("a fromAuth call whose token's claim moves (same user, a refresh) during the retry: the replacement goes to the refused call's shard (r4736082122)", async () => {
    const { s, ran } = shardSrv();
    const add = routed<FunctionReference<"mutation", "public", { body: string }, string>>("notes:add", { kind: "org", fromClaim: "org" });
    let org = "a";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = 0;
    const plugin: ClientPlugin = { name: "p", mutationArgs: (a) => ({ wireArgs: { ...a } }), retry: () => (asked++, gate.then(() => ({ body: "fresh" }))) };
    const client = makeClient(s, { plugins: [plugin], defaultShard: undefined as never, auth: () => `${b64({ alg: "none" })}.${b64({ sub: "ana", org })}.x` });
    const out = settle(client.mutation(add, { body: "taken" }));
    await until(() => asked === 1);
    // The active org changes on a refresh of the same user's token: not an identity switch (`identityGen` stays).
    org = "b";
    s.expireAuth();
    await tick(30);
    release();
    expect(await out).toMatchObject({ ok: expect.any(String) });
    expect(ran).toEqual([
      { body: "taken", shard: "org:a" },
      { body: "fresh", shard: "org:a" },
    ]);
    expect(s.rows("org:b", "notes")).toEqual([]);
    client.close();
  });

  it("a call routed by its args: a replacement with another routing value still goes to the refused call's shard", async () => {
    const { s, ran } = shardSrv();
    const add = routed<FunctionReference<"mutation", "public", { org: string; body: string }, string>>("notes:add", { kind: "org", fromArg: "org" });
    const plugin: ClientPlugin = { name: "p", mutationArgs: (a) => ({ wireArgs: { ...a } }), retry: () => Promise.resolve({ org: "b", body: "fresh" }) };
    const client = makeClient(s, { plugins: [plugin], defaultShard: undefined as never });
    expect(await settle(client.mutation(add, { org: "a", body: "taken" }))).toMatchObject({ ok: expect.any(String) });
    expect(ran.map((r) => r.shard)).toEqual(["org:a", "org:a"]);
    expect(s.rows("org:b", "notes")).toEqual([]);
    client.close();
  });

  it("a refusal retried after setAuth(bob) is not queued again as bob: the call rejects with the server's error (P1)", async () => {
    const { s, ran } = srv();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = 0;
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: { ...a } }),
      retry: (m) => (asked++, gate.then(() => ({ channel: m.args.channel as string, body: "fresh" }))),
    };
    // Opaque tokens: the client cannot tell alice's identity from bob's, only that it changed.
    const client = makeClient(s, { plugins: [plugin], auth: () => "user:alice" });
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    await until(() => asked === 1);
    client.setAuth(() => "user:bob");
    await tick(20);
    release();
    expect(await out).toEqual({ err: "DocumentExists" });
    await tick(20);
    expect(ran).toEqual([{ body: "taken", who: "alice" }]);
    client.close();
  });

  it("the same identity all along: the retried call runs (a token refresh is not a switch)", async () => {
    const { s, ran } = srv();
    const plugin: ClientPlugin = { name: "p", mutationArgs: (a) => ({ wireArgs: { ...a } }), retry: (m) => Promise.resolve({ channel: m.args.channel, body: "fresh" }) };
    const client = makeClient(s, { plugins: [plugin], auth: () => "user:alice" });
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }))).toMatchObject({ ok: expect.any(String) });
    expect(ran.map((r) => [r.body, r.who])).toEqual([
      ["taken", "alice"],
      ["fresh", "alice"],
    ]);
    client.close();
  });

  it("discardPending: a queued call's `discarded` never reaches retry and nothing is sent (P2)", async () => {
    const { s, ran } = srv();
    s.refuseConnections = 1_000_000;
    const asked: unknown[] = [];
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: { ...a } }),
      retry: (m, e) => (asked.push(code(e)), Promise.resolve({ ...m.args, body: "again" })),
    };
    const client = makeClient(s, { plugins: [plugin], backoff: { initialMs: 5, maxMs: 5 } });
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "x" }));
    await tick(20);
    expect(await client.discardPending()).toBe(1);
    expect(await out).toEqual({ err: "discarded" });
    s.refuseConnections = 0;
    await tick(100);
    expect(asked).toEqual([]);
    expect(ran).toEqual([]);
    client.close();
  });

  it("discardPending while a retry is in flight: counted, the caller rejects with `discarded`, the retried call never runs", async () => {
    const { s, ran } = srv();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = 0;
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: { ...a } }),
      retry: (m) => (asked++, gate.then(() => ({ channel: m.args.channel as string, body: "fresh" }))),
    };
    const client = makeClient(s, { plugins: [plugin] });
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    await until(() => asked === 1);
    expect(await client.discardPending()).toBe(1);
    expect(await out).toEqual({ err: "discarded" });
    release();
    await tick(30);
    expect(ran.map((r) => r.body)).toEqual(["taken"]);
    expect(client.connectionState().pendingMutations).toBe(0);
    // A later call goes through (nothing holds the order).
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "next" }))).toMatchObject({ ok: expect.any(String) });
    client.close();
  });

  it("a retry that throws (or answers undefined, or rejects): the caller gets the server's error, or the retry's (CodeRabbit)", async () => {
    const { s } = srv();
    let mode: "throw" | "none" | "reject" = "throw";
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: { ...a } }),
      retry: () => {
        if (mode === "throw") throw new Error("retry exploded");
        return mode === "reject" ? Promise.reject(Object.assign(new Error("locked"), { code: "E2eeLocked" })) : undefined;
      },
    };
    const client = makeClient(s, { plugins: [plugin] });
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }))).toEqual({ err: "DocumentExists" });
    mode = "none";
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }))).toEqual({ err: "DocumentExists" });
    mode = "reject";
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }))).toEqual({ err: "E2eeLocked" });
    client.close();
  });

  it("only a server's refusal reaches retry: not close(), nor a failure of the plugin's own `result`", async () => {
    const { s } = srv();
    const asked: unknown[] = [];
    let failResult = false;
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: { ...a } }),
      retry: (_m, e) => (asked.push(code(e) ?? (e as Error).message), undefined),
      result: (v) => {
        if (failResult) throw new Error("cannot decode");
        return v;
      },
    };
    const client = makeClient(s, { plugins: [plugin] });
    failResult = true;
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "ok" }))).toEqual({ err: "cannot decode" });
    failResult = false;
    // The server never sees it (held): close() rejects it.
    s.open(SHARD)[0]!.holdIncoming();
    const queued = settle(client.mutation(api.messages.post, { channel: "c", body: "later" }));
    await tick(10);
    client.close();
    expect(await queued).toEqual({ err: "closed" });
    expect(asked).toEqual([]);
  });

  it("a call resent after a possible commit is not retried: its own committed attempt may be what the server refuses (N1)", async () => {
    const { s, ran } = srv();
    const asked: unknown[] = [];
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: { ...a } }),
      retry: (m, e) => (asked.push(code(e)), Promise.resolve({ ...m.args, body: "copy" })),
    };
    const client = makeClient(s, { plugins: [plugin] });
    client.subscribe(api.messages.list, { channel: "c" }, {}, () => {});
    await until(() => s.open(SHARD).length === 1);
    const ws = s.open(SHARD)[0]!;
    // The first attempt commits, its answer is lost; the server's dedup row expired before the resend.
    ws.hold();
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "once" }));
    await until(() => ran.length === 1);
    s.shard(SHARD).dedup.clear();
    ws.drop();
    expect(await out).toEqual({ err: "DocumentExists" });
    expect(asked).toEqual([]);
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["once"]);
    client.close();
  });

  it("`refused` hears every refusal by the server, also of a call that was sent again, and no failure of the client's; a throw in it changes nothing (#793)", async () => {
    const { s } = srv();
    const heard: string[] = [];
    const told = (name: string): ClientPlugin => ({
      name,
      refused: (m, e) => {
        heard.push(`${name} ${String(m.args.body)} ${String(code(e))}`);
        if (name === "b") throw new Error("a hook of the app's");
      },
    });
    const client = makeClient(s, { plugins: [composePlugins({ ...told("a"), mutationArgs: (x) => ({ wireArgs: { ...x } }) }, told("b"))] });
    client.subscribe(api.messages.list, { channel: "c" }, {}, () => {});
    await until(() => s.open(SHARD).length === 1);
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }))).toEqual({ err: "DocumentExists" });
    expect(heard).toEqual(["a taken DocumentExists", "b taken DocumentExists"]);
    // Its answer is lost: sent again on the next socket, and refused there.
    const ws = s.open(SHARD)[0]!;
    ws.hold();
    const again = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    await tick();
    ws.drop();
    expect(await again).toEqual({ err: "DocumentExists" });
    expect(heard.length).toBe(4);
    // Accepted, or dropped by the client: not heard.
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "new" }))).toMatchObject({ ok: expect.anything() });
    s.open(SHARD)[0]!.hold();
    const last = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    client.close();
    expect(await last).toEqual({ err: "closed" });
    expect(heard.length).toBe(4);
  });

  it("a JWT session's first call, made before its first token answer, is retried: the identity it was sent as is its own (S2)", async () => {
    const { s, ran } = srv();
    let asked = 0;
    const plugin: ClientPlugin = { name: "p", mutationArgs: (a) => ({ wireArgs: { ...a } }), retry: (m) => (asked++, Promise.resolve({ ...m.args, body: "fresh" })) };
    const client = makeClient(s, { plugins: [plugin], auth: async () => (await tick(5), jwt("alice")) });
    expect(await settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }))).toHaveProperty("ok");
    expect(asked).toBe(1);
    expect(ran).toEqual([
      { body: "taken", who: "alice" },
      { body: "fresh", who: "alice" },
    ]);
    client.close();
  });

  it("the same fetcher answering for bob while a retry is in flight: nothing is queued as bob (S2)", async () => {
    const { s, ran } = srv();
    let who = "alice";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked = 0;
    const plugin: ClientPlugin = { name: "p", mutationArgs: (a) => ({ wireArgs: { ...a } }), retry: (m) => (asked++, gate.then(() => ({ ...m.args, body: "fresh" }))) };
    const client = makeClient(s, { plugins: [plugin], auth: () => jwt(who) });
    await settle(client.mutation(api.messages.post, { channel: "c", body: "warm" }));
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    await until(() => asked === 1);
    who = "bob";
    s.expireAuth();
    await tick(50);
    release();
    expect(await out).toEqual({ err: "DocumentExists" });
    await tick(20);
    expect(ran.filter((r) => r.who === "bob")).toEqual([]);
    client.close();
  });

  it("close() while a retry hook never settles: the caller rejects with `closed` (S1)", async () => {
    const { s, ran } = srv();
    let asked = 0;
    const plugin: ClientPlugin = { name: "p", mutationArgs: (a) => ({ wireArgs: { ...a } }), retry: () => (asked++, new Promise(() => {})) };
    const client = makeClient(s, { plugins: [plugin] });
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    await until(() => asked === 1);
    client.close();
    expect(await Promise.race([out, tick(50).then(() => "pending")])).toEqual({ err: "closed" });
    expect(ran).toHaveLength(1);
  });

  it("a retry answering a value that is not a promise: the caller settles with the call it queued (N2)", async () => {
    const { s, ran } = srv();
    const plugin = { name: "p", mutationArgs: (a: Record<string, unknown>) => ({ wireArgs: { ...a } }), retry: () => ({ channel: "c", body: "plain value" }) } as unknown as ClientPlugin;
    const client = makeClient(s, { plugins: [plugin] });
    const out = settle(client.mutation(api.messages.post, { channel: "c", body: "taken" }));
    expect(await Promise.race([out, tick(100).then(() => "pending")])).toHaveProperty("ok");
    expect(ran.map((r) => r.body)).toEqual(["taken", "plain value"]);
    // Nothing left in flight: discardPending counts none.
    expect(await client.discardPending()).toBe(0);
    client.close();
  });
});

describe("plugins: the host", () => {
  it("is a frozen `{ refresh }`, never the client: a plugin cannot read through it (S3)", () => {
    const { s } = srv();
    let host: unknown;
    let closedWith: unknown;
    const plugin: ClientPlugin = { name: "p", attach: (h) => (host = h), session: (e, h) => void (e === "close" && (closedWith = h)) };
    const client = makeClient(s, { plugins: [plugin] });
    expect(Object.keys(host as object)).toEqual(["refresh"]);
    expect(Object.isFrozen(host)).toBe(true);
    expect(host).not.toBe(client);
    expect((host as { query?: unknown }).query).toBeUndefined();
    client.close();
    expect(closedWith).toBe(host);
  });
});

describe("plugins: the order of plugin mutations", () => {
  it("a call whose wire args the encoder refuses (after its turn) still releases the order: the next one is sent (P3)", async () => {
    const ran: unknown[] = [];
    const s = messagesServer({ mutations: { "messages:post": (db, a) => (ran.push(a.body), db.insert("messages", a)) } });
    const plugin: ClientPlugin = {
      name: "p",
      mutationArgs: (a) => {
        const w: Record<string, unknown> = { ...a };
        if (a.body === "bad") {
          const cyc: Record<string, unknown> = {};
          cyc.self = cyc;
          w.cyc = cyc;
        }
        return { wireArgs: Promise.resolve(w) };
      },
    };
    const client = makeClient(s, { plugins: [plugin] });
    client.subscribe(api.messages.list, { channel: "c" }, {}, () => {});
    await until(() => s.open(SHARD).length === 1);
    const a = settle(client.mutation(api.messages.post, { channel: "c", body: "bad" }));
    expect(await a).toMatchObject({ err: expect.any(String) });
    const b = settle(client.mutation(api.messages.post, { channel: "c", body: "good" }));
    expect(await Promise.race([b, tick(1000).then(() => "stuck")])).toMatchObject({ ok: expect.any(String) });
    expect(ran).toEqual(["good"]);
    expect(client.connectionState().pendingMutations).toBe(0);
    client.close();
  });
});
