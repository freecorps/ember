// One storage, more than one person: what a user stored is there for that user, and for nobody else (store.ts, "One user
// at a time"), whoever signs in or out, in whichever tab, and whatever fails in between.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberClient, stableStringify, unsafeRef, type EmberClientOptions, type LocalIdentity, type QuerySnapshot, type QueryUpdate, type StorageAdapter } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { query, v } from "@freecorps/ember-server";
import { ownerKey, recordKey, type OfflineBackend } from "../src/backend.ts";
import { expoSqliteStorage } from "../src/expo-sqlite.ts";
import { memoryStorage, type OfflineStore } from "../src/index.ts";
import { RemoteStorage, serveStorage, type Endpoint } from "../src/remote.ts";
import { engineServer, messages, offlineQueries, schema } from "./app.ts";
import { backend, BACKENDS, NodeExpoDatabase } from "./backends.ts";

const SHARD = "org:acme";
const jwt = (sub: string, more: Record<string, unknown> = {}) => `x.${Buffer.from(JSON.stringify({ sub, exp: 4_000_000_000, ...more })).toString("base64url")}.y`;
const subjectOf = (token: string) => (token.startsWith("x.") ? (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string }).sub : token.split("-")[1]!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** `list` whose handler takes the reader into account, and one that asks for a signed-in user: what apps do. */
const queries = {
  messages: {
    ...offlineQueries.messages,
    mine: query({ args: { channel: v.string() }, handler: (ctx: any, { channel }: { channel: string }) => (messages.list as any).handler(ctx, { channel }).filter((d: any) => d.author === ctx.auth.getUserIdentity()?.subject) }),
    signedIn: query({ args: { channel: v.string() }, handler: (ctx: any, { channel }: { channel: string }) => {
      if (!ctx.auth.getUserIdentity()) throw new Error("sign in");
      return (messages.list as any).handler(ctx, { channel });
    } }),
  },
};
const ana = { subject: "ana" };
const bob = { subject: "bob" };
const A = { channel: "a" };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** Only "ana" has messages: anyone else gets none, or (`deny`) is refused. */
function server(deny = false) {
  const e = engineServer();
  for (const body of ["ana's 1", "ana's 2"]) e.m("messages:send", { channel: "a", body });
  const rows = (e.q("messages:list", A) as Record<string, unknown>[]).map((d) => ({ ...d, author: "ana" }));
  const answer = (f: (ana: boolean) => unknown) => (_db: unknown, _args: unknown, ctx: { identity: { subject: string } | null }) => {
    const is = ctx.identity?.subject === "ana";
    if (deny && !is) throw new FakeFunctionError("forbidden", "not yours");
    return f(is);
  };
  const list = answer((is) => (is ? rows : []));
  return new FakeEmberServer({
    ident: true,
    verify: (t) => ({ subject: subjectOf(t) }),
    queries: { "messages:list": list, "messages:mine": list, "messages:signedIn": list, "messages:latest": list, "messages:search": answer((is) => (is ? rows.map((d) => (d as any).body) : [])), "messages:count": answer((is) => (is ? 2 : 0)) },
    mutations: {},
  });
}
type Who = string | null | undefined;
function client(srv: FakeEmberServer, storage: StorageAdapter, who: Who, online = true, more: Partial<EmberClientOptions> = {}) {
  const c = new EmberClient({
    url: "https://ember.test",
    WebSocket: srv.WebSocket,
    fetch: srv.fetch,
    connectivity: { isOnline: () => online, subscribe: () => () => {} },
    defaultShard: SHARD,
    heartbeat: false,
    httpFirst: false,
    storage,
    onError: () => {},
    ...(who ? { auth: async () => (who.includes("-") ? who : jwt(who)) } : {}),
    ...more,
  });
  cleanups.push(() => c.close());
  if (online) onlineClients.add(c);
  return c;
}
const onlineClients = new WeakSet<EmberClient>();
const text = (s: QuerySnapshot) => (s.status !== "success" ? s.status : `${s.source ?? "server"}: ${Array.isArray(s.value) ? (s.value as any[]).map((d) => d.body ?? d).join(", ") : String(s.value)}`);
/** All that a subscription showed: online up to the server's answer, else until the storage had its say. */
async function seen(c: EmberClient, fn: string, args: Record<string, unknown> = A): Promise<string[]> {
  const out: string[] = [];
  const off = c.subscribe(unsafeRef(`messages:${fn}`), args, {}, (s) => out.push(text(s)));
  await c.ready();
  if (onlineClients.has(c)) await vi.waitFor(() => expect(out.some((s) => s.startsWith("server: ") || s === "error")).toBe(true), { timeout: 5_000, interval: 1 });
  // (The token is asked for, the local run is queued, and its result is told: a turn each at most.)
  for (let i = 0; i < 4; i++) {
    await sleep(0);
    await c.flushStorage();
  }
  off();
  return out;
}
const READS: Array<[string, Record<string, unknown>]> = [["list", A], ["mine", A], ["signedIn", A], ["latest", { channel: "a", n: 5 }], ["search", { q: "ana" }], ["count", {}]];
async function all(c: EmberClient) {
  const out: string[] = [];
  for (const [fn, args] of READS) out.push(...(await seen(c, fn, args)));
  return out;
}
const HERS = "ana's 1, ana's 2";
const nothingOfHers = (shown: string[]) => expect(shown.filter((s) => s.includes("ana's") || s === "cache: 2" || s === "local: 2")).toEqual([]);
const finish = async (c: EmberClient) => {
  await c.flushStorage();
  c.close();
  await sleep(5);
};

const upd = (fn: string, value: unknown, more: Partial<QueryUpdate> & { args?: Record<string, unknown> } = {}): QueryUpdate => {
  const args = more.args ?? A;
  return { shard: SHARD, fn: `messages:${fn}`, value, version: 1, epoch: "E", ...more, args, argsJson: stableStringify(args) };
};
const req = (fn: string, identity: LocalIdentity | null, args: Record<string, unknown> = A) => ({ shard: SHARD, fn: `messages:${fn}`, args, argsJson: stableStringify(args), identity });
const row = (i: number, body: string, more: Record<string, unknown> = {}) => ({ _id: `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`, _creationTime: i, channel: "a", body, ...more });
const local = async (s: OfflineStore, fn: string, who: LocalIdentity | null, args: Record<string, unknown> = A) => {
  const r = await s.runQueryLocally(req(fn, who, args));
  return r && (Array.isArray(r.value) ? (r.value as any[]).map((d) => d.body ?? d) : r.value);
};
const io = (s: OfflineStore) => (s as unknown as { backend: OfflineBackend }).backend;

describe.each(BACKENDS)("one storage, two people: %s", (kind) => {
  const storage = (more: object = {}) => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    return () => {
      const s = b.make({ schema, queries, ...more });
      cleanups.push(() => s.close().catch(() => undefined));
      return s;
    };
  };
  /** Ana was here, online, and her tab is closed. */
  const anaWasHere = async (srv = server()) => {
    const make = storage();
    const c = client(srv, make(), "ana");
    await all(c);
    await finish(c);
    return { srv, make };
  };

  it("another user signs in, in the same session: none of it is shown, online or where the server refuses", async () => {
    for (const deny of [false, true]) {
      const srv = server(deny);
      const c = client(srv, storage()(), "ana");
      expect(await seen(c, "list")).toContain(`server: ${HERS}`);
      await all(c);
      c.setAuth(async () => jwt("bob"));
      const shown = await all(c);
      nothingOfHers(shown);
      expect(shown.at(-1)).toBe(deny ? "error" : "server: 0");
      await finish(c);
    }
  });

  it("another user signed in, and starts again without a network: none of it is shown", async () => {
    const { srv, make } = await anaWasHere();
    const c = client(srv, make(), "bob");
    // (Something else than what she looked at.)
    await seen(c, "list", { channel: "b" });
    await finish(c);
    const again = client(srv, make(), "bob", false);
    nothingOfHers(await all(again));
  });

  it("signed out: nothing is shown, and all of it when the same user is back, without a network too", async () => {
    const { srv, make } = await anaWasHere();
    const c = client(srv, make(), "ana", false);
    expect(await seen(c, "list")).toEqual([`local: ${HERS}`]);
    c.setAuth(undefined);
    nothingOfHers(await all(c));
    await finish(c);
    const nobody = client(srv, make(), null, false);
    nothingOfHers(await all(nobody));
    nobody.setAuth(async () => jwt("ana"));
    expect(await seen(nobody, "list")).toContain(`local: ${HERS}`);
    expect(await seen(nobody, "mine")).toContain(`local: ${HERS}`);
    expect(await seen(nobody, "count", {})).toContain("cache: 2");
  });

  it("signed out before the storage was read: this session and the next one know", async () => {
    const { srv, make } = await anaWasHere();
    const c = client(srv, make(), "ana", false);
    c.setAuth(undefined);
    nothingOfHers(await all(c));
    await finish(c);
    const s = make();
    expect(await s.load()).toEqual({ identity: null });
    await s.close();
    nothingOfHers(await all(client(srv, make(), null, false)));
  });

  it("the same user with a new token, other claims, or after a restart: all of it stays", async () => {
    const { srv, make } = await anaWasHere();
    const store = make();
    const c = client(srv, store, "ana", false);
    expect(await seen(c, "list")).toEqual([`local: ${HERS}`]);
    c.setAuth(async () => jwt("ana", { jti: "2", org: "other", role: "admin" }));
    expect(await seen(c, "list")).toContain(`local: ${HERS}`);
    expect(await seen(c, "mine")).toContain(`local: ${HERS}`);
    expect(await seen(c, "count", {})).toContain("cache: 2");
    await finish(c);
    expect(await seen(client(srv, make(), "ana", false), "list")).toEqual([`local: ${HERS}`]);
  });

  it("a token that does not say who the user is: offline as before", async () => {
    const srv = server();
    const make = storage();
    const c = client(srv, make(), "opaque-ana");
    await seen(c, "list");
    await finish(c);
    for (const token of ["opaque-ana", "refreshed-ana"]) {
      const again = client(srv, make(), token, false);
      expect(await seen(again, "list")).toEqual([`local: ${HERS}`]);
      await finish(again);
    }
    // Who signs in with one that does say it does not get it.
    const known = client(srv, make(), "bob");
    await seen(known, "list", { channel: "b" });
    nothingOfHers(await all(known));
    await finish(known);
    nothingOfHers(await all(client(srv, make(), "bob", false)));
  });

  it("what is not hers to read is gone from the disk before the next user's query runs; if it cannot go, nothing runs", async () => {
    const make = storage();
    const s = make();
    await s.load();
    await s.applyPatch(upd("list", [row(1, "ana's")], { identity: ana }));
    const be = io(s);
    const commit = be.commit.bind(be);
    be.commit = () => {
      throw new Error("disk full");
    };
    await expect(s.runQueryLocally(req("list", bob))).rejects.toThrow("disk full");
    const got: unknown[] = [];
    const errors: string[] = [];
    const off = s.watchQueryLocally(req("list", bob), (r) => got.push(r), (e) => errors.push(e.message));
    await s.flush();
    expect([got, errors]).toEqual([[], ["disk full"]]);
    off();
    // Nor is his value stored beside hers.
    await expect(s.applyPatch(upd("latest", [row(2, "bob's")], { args: { channel: "a", n: 5 }, identity: bob }))).rejects.toThrow("disk full");
    expect(await local(s, "list", ana)).toEqual(["ana's"]);
    // It went, and the tab with it, before his query ran.
    be.commit = async (shard, c) => {
      await commit(shard, c);
      throw new Error("the page is gone");
    };
    await expect(s.runQueryLocally(req("list", bob))).rejects.toThrow("the page is gone");
    await s.close();
    const s2 = make();
    await s2.load();
    expect(await local(s2, "list", bob)).toEqual([]);
    expect(await local(s2, "list", ana)).toEqual([]);
  });

  it("two people's values handed over together: each has the shard alone", async () => {
    const s = storage()();
    await s.load();
    await s.applyPatch(upd("count", 2, { args: {}, identity: ana }));
    await Promise.all([
      s.applyPatch(upd("list", [row(1, "ana's"), row(2, "shared", { author: "ana" })], { identity: ana })),
      s.applyPatch(upd("latest", [row(2, "shared"), row(3, "bob's")], { args: { channel: "a", n: 5 }, identity: bob })),
      s.applyPatch(upd("list", [row(4, "bob's other")], { args: { channel: "b" }, identity: bob })),
    ]);
    const mine = (await s.runQueryLocally(req("list", bob)))!.value as any[];
    expect(mine.map((d) => [d.body, d.author])).toEqual([["shared", undefined], ["bob's", undefined], ["bob's other", undefined]]);
    expect(await local(s, "list", ana)).toEqual([]);
    // A value that holds no rows is only ever shown to its owner: it stays.
    expect([await local(s, "count", ana, {}), await local(s, "count", bob, {})]).toEqual([2, undefined]);
  });

  it("what a visitor stored stays when a user signs in, but for rows that hold what that user got", async () => {
    const make = storage();
    let s = make();
    await s.load();
    await s.applyPatch(upd("list", [row(1, "public"), row(2, "page")], { identity: null }));
    await s.applyPatch(upd("latest", [row(3, "also public")], { args: { channel: "a", n: 1 }, identity: null }));
    await s.setIdentity(ana);
    expect(await local(s, "list", ana)).toEqual(["public", "page", "also public"]);
    // She gets more of the second row than a visitor does: what holds it for a visitor goes.
    await s.applyPatch(upd("latest", [row(2, "page, with her note")], { args: { channel: "a", n: 9 }, identity: ana }));
    expect(await local(s, "list", ana)).toEqual(["page, with her note", "also public"]);
    await s.setIdentity(null);
    // Not run over her rows: the stored value.
    expect(await local(s, "latest", null, { channel: "a", n: 1 })).toEqual(["also public"]);
    await s.close();
    s = make();
    await s.load();
    expect(await local(s, "list", null)).toBeUndefined();
    expect(await local(s, "latest", null, { channel: "a", n: 1 })).toEqual(["also public"]);
    await s.setIdentity(bob);
    expect(await local(s, "list", bob)).toEqual(["also public"]);
    await s.setIdentity(null);
    expect(await local(s, "list", null)).toEqual(["also public"]);
  });

  it("a value that does not say whose it is belongs to the user who was signed in, and drops nothing", async () => {
    const make = storage();
    const s = make();
    await s.load();
    await s.setIdentity(ana);
    await s.applyPatch(upd("list", [row(1, "ana's")], { identity: ana }));
    // (From a server render; from a client before owners.)
    await s.applyPatch(upd("latest", [row(2, "rendered")], { args: { channel: "a", n: 1 }, ownerUnknown: true }));
    await s.applyPatch(upd("latest", [row(3, "older")], { args: { channel: "a", n: 2 } }));
    await s.applyPatch(upd("count", 3, { args: {} }));
    await s.applyPatch(upd("list", [row(4, "elsewhere")], { shard: "org:other" }));
    expect(await local(s, "list", ana)).toEqual(["ana's", "rendered", "older"]);
    await s.setIdentity(null);
    // Signed out: hers too.
    expect([await local(s, "count", null, {}), (await s.runQueryLocally({ ...req("list", null), shard: "org:other" }))?.value]).toEqual([undefined, undefined]);
    await s.setIdentity(ana);
    expect(await local(s, "list", ana)).toEqual(["ana's", "rendered", "older"]);
    await s.close();
    const s2 = make();
    await s2.load();
    // Asked before the storage is told who it is, and after.
    expect(await local(s2, "count", bob, {})).toBeUndefined();
    expect(await local(s2, "list", bob)).toEqual([]);
    await s2.setIdentity(bob);
    expect(await local(s2, "count", bob, {})).toBeUndefined();
    expect((await s2.runQueryLocally({ ...req("list", bob), shard: "org:other" }))!.value).toEqual([]);
  });

  it("who signed in is stored also when what the user before left cannot be dropped", async () => {
    const make = storage();
    const s = make();
    await s.load();
    await s.setIdentity(ana);
    await s.applyPatch(upd("latest", [row(3, "older")], { args: { channel: "a", n: 2 } }));
    await s.applyPatch(upd("count", 3, { args: {} }));
    const be = io(s);
    const commit = be.commit.bind(be);
    be.commit = () => {
      throw new Error("disk full");
    };
    await expect(s.setIdentity(bob)).rejects.toThrow("disk full");
    be.commit = commit;
    expect(await local(s, "count", bob, {})).toBeUndefined();
    await s.close();
    const s2 = make();
    expect(await s2.load()).toEqual({ identity: bob });
    expect(await local(s2, "count", bob, {})).toBeUndefined();
    expect(await local(s2, "list", bob)).toEqual([]);
  });

  it("a visitor's stored page, a user's draft of a document on it, and a sign-out online: the draft is nobody else's", async () => {
    const post = (body: string) => row(1, body, { author: "ana" });
    const srv = new FakeEmberServer({
      ident: true,
      verify: (t) => ({ subject: subjectOf(t) }),
      mutations: {},
      queries: { "messages:list": () => [post("published")], "messages:mine": (_db: unknown, _args: unknown, ctx: { identity: { subject: string } | null }) => (ctx.identity?.subject === "ana" ? [post("ana's draft")] : []) },
    });
    const make = storage();
    const c = client(srv, make(), null);
    await seen(c, "list");
    c.setAuth(async () => jwt("ana"));
    const mine: string[] = [];
    c.subscribe(unsafeRef("messages:mine"), A, {}, (s) => mine.push(text(s)));
    await vi.waitFor(() => expect(mine.at(-1)).toBe("server: ana's draft"));
    await c.flushStorage();
    // Signed out with it on the screen: a visitor's value takes the place of hers.
    c.setAuth(undefined);
    await vi.waitFor(() => expect(mine.at(-1)).toBe("server: "));
    await finish(c);
    for (const who of [null, "bob"]) {
      const next = client(srv, make(), who, false);
      nothingOfHers(await all(next));
      await finish(next);
    }
  });

  it("a value of hers that no longer holds a row leaves nothing of it in a visitor's", async () => {
    // Handed over together with a visitor's from another tab: whose value came last says what the row holds.
    for (const [order, left] of [["visitor, ana, visitor", ["public 2"]], ["visitor, ana, visitor, ana", []]] as const) {
      const s = storage()();
      await s.load();
      await s.applyPatch(upd("list", [row(1, "public"), row(2, "page")], { identity: null }));
      await s.setIdentity(ana);
      const each = order.split(", ").map((who, i) => ({ who, args: { channel: "a", n: i + 7 }, i }));
      await Promise.all(each.map(({ who, args, i }) => s.applyPatch(upd("latest", [row(1, who === "ana" ? "her note" : `public ${i}`)], { args, identity: who === "ana" ? ana : null }))));
      for (const { who, args } of each) if (who === "ana") await s.applyPatch(upd("latest", [], { args, identity: ana, version: 2 }));
      await s.setIdentity(null);
      expect(await local(s, "list", null)).toEqual(left);
      await s.setIdentity(bob);
      expect(await local(s, "list", bob)).toEqual(left);
    }
  });

  it("somebody else is another issuer's user of the same name too, and takes nothing in a shard that they do not use", async () => {
    const s = storage()();
    await s.load();
    const elsewhere = { subject: "ana", issuer: "https://elsewhere" };
    await s.setIdentity(ana);
    await s.applyPatch(upd("list", [row(1, "ana's")], { identity: ana }));
    await s.applyPatch(upd("list", [row(2, "ana's")], { identity: ana, shard: "org:other" }));
    await s.applyPatch(upd("latest", [row(3, "older")], { args: { channel: "a", n: 2 } }));
    await s.setIdentity(elsewhere);
    expect(await local(s, "list", elsewhere)).toEqual([]);
    await s.setIdentity(ana);
    expect(await local(s, "list", ana)).toEqual([]);
    expect((await s.runQueryLocally({ ...req("list", ana), shard: "org:other" }))!.value).toEqual([row(2, "ana's")]);
  });

  it("a store of an older version, signed out since: what does not say whose it is stays the user's before", async () => {
    const make = storage();
    let s = make();
    await s.load();
    await io(s).setMeta("identity", JSON.stringify(ana));
    await s.applyPatch(upd("count", 7, { args: {} }));
    await s.close();
    s = make();
    await s.load();
    await s.setIdentity(null);
    expect([await local(s, "count", null, {}), await local(s, "count", bob, {})]).toEqual([undefined, undefined]);
    await s.setIdentity(ana);
    expect(await local(s, "count", ana, {})).toBe(7);
  });

  it("a token that does not say who the user is, after one that did: nothing runs as the user stored before", async () => {
    const { srv, make } = await anaWasHere();
    const store = make();
    const c = client(srv, store, "opaque-guest", false);
    const { fetchToken } = c as unknown as { fetchToken(): Promise<unknown> };
    const screen: string[] = [];
    c.subscribe(unsafeRef("messages:list"), A, {}, (s) => screen.push(text(s)));
    await vi.waitFor(() => expect(screen.at(-1)).toBe(`local: ${HERS}`));
    // The source answers.
    await fetchToken.call(c);
    await vi.waitFor(() => expect(screen.at(-1)).not.toContain(HERS));
    nothingOfHers(await all(c));
    await finish(c);
    // Nor at the next start, before the source has answered.
    nothingOfHers(await all(client(srv, make(), "opaque-guest", false)));
    const back = client(srv, make(), "ana", false);
    await back.ready();
    await fetchToken.call(back);
    expect(await seen(back, "list")).toContain(`local: ${HERS}`);
  });

  it("a user whose token does not say who it is signs out: what they stored is gone, though the disk is full; another source alone changes nothing", async () => {
    for (const full of [false, true]) {
      const srv = server();
      const make = storage();
      const c = client(srv, make(), "opaque-ana");
      await seen(c, "list");
      await seen(c, "list", { channel: "b" });
      c.setAuth(async () => "refreshed-ana");
      await finish(c);
      const store = make();
      const d = client(srv, store, "opaque-ana", false);
      expect(await seen(d, "list")).toEqual([`local: ${HERS}`]);
      const be = io(store);
      const commit = be.commit.bind(be);
      if (full)
        be.commit = () => {
          throw new Error("disk full");
        };
      d.setAuth(undefined);
      await sleep(0);
      await d.flushStorage();
      // Before anything reads it.
      if (!full) expect([...(store as unknown as { records: Map<string, unknown> }).records.keys()]).toEqual([]);
      nothingOfHers(await all(d));
      be.commit = commit;
      await finish(d);
      for (const who of [null, "opaque-other", "bob"]) {
        const next = client(srv, make(), who, false);
        nothingOfHers(await all(next));
        await finish(next);
      }
    }
  });

  it("another source that has not answered yet does not end who is stored", async () => {
    const { srv, make } = await anaWasHere();
    const store = make();
    const c = client(srv, store, "ana", false);
    c.setAuth(() => new Promise<string>(() => {}));
    await c.ready();
    await finish(c);
    const s = make();
    expect(await s.load()).toEqual({ identity: ana });
  });

  it("the source said that nobody is signed in before the storage was read: the next start knows", async () => {
    const { srv, make } = await anaWasHere();
    const store = make();
    const load = store.load.bind(store);
    store.load = () => sleep(10).then(load);
    const c = client(srv, store, null, false, { auth: async () => null });
    await (c as unknown as { fetchToken(): Promise<unknown> }).fetchToken();
    await c.ready();
    await finish(c);
    nothingOfHers(await all(client(srv, make(), "ana", false)));
  });

  it("what a visitor stores drops nothing of a user's, also where they share a row", async () => {
    const s = storage()();
    await s.load();
    await s.setIdentity(ana);
    await s.applyPatch(upd("list", [row(1, "hers"), row(2, "hers")], { identity: ana }));
    await s.setIdentity(null);
    await s.applyPatch(upd("latest", [row(1, "public")], { args: { channel: "a", n: 1 }, identity: null }));
    expect(await local(s, "latest", null, { channel: "a", n: 1 })).toEqual(["public"]);
    await s.setIdentity(ana);
    expect(await local(s, "list", ana)).toEqual(["public", "hers"]);
  });

  it("a store where an older version left one row to a visitor's value and to a user's: neither the visitor nor the next user reads it", async () => {
    const make = storage();
    let s = make();
    await s.load();
    await s.setIdentity(null);
    await s.applyPatch(upd("list", [row(1, "public"), row(2, "page")], { identity: null }));
    const doc = row(1, "ana's draft");
    const { shard, fn, args, argsJson } = upd("latest", [], { args: { channel: "a", n: 9 } });
    await io(s).commit(SHARD, { upsert: [{ table: "messages", doc }], put: [{ key: recordKey(shard, fn, argsJson), shard, fn, args, argsJson, value: [doc], version: 1, owner: ownerKey(ana), updatedAt: Date.now(), ids: [doc._id], rules: 0 }] });
    await s.close();
    s = make();
    await s.load();
    expect(await local(s, "list", null)).toBeUndefined();
    expect(await local(s, "latest", ana, { channel: "a", n: 9 })).toEqual(["page", "ana's draft"]);
    await s.setIdentity(bob);
    expect(await local(s, "list", bob)).toEqual([]);
  });

  it("a tab of 0.12.2 beside a leader of this version: its values are answered for, and not stored", async () => {
    const store = storage()();
    await store.load();
    const listeners = new Set<(e: { data: unknown }) => void>();
    const answers: any[] = [];
    const served = serveStorage(store, { postMessage: (m) => void answers.push(m), addEventListener: (_, l) => void listeners.add(l), removeEventListener: (_, l) => void listeners.delete(l) }, { address: "leader" });
    cleanups.push(() => served.stop());
    // (Its calls name no server. What it stores as a visitor's may be ana's, from before she signed out.)
    const call = async (id: number, from: string, op: string, a: unknown[], more: object = {}) => {
      for (const l of listeners) l({ data: { ember: "offline/1", k: "req", id, from, to: "leader", op, a, ...more } });
      await vi.waitFor(() => expect(answers.find((m) => m.k === "res" && m.id === id)?.ok).toBe(true));
      return answers.find((m) => m.k === "res" && m.id === id).v;
    };
    const value = [upd("list", [row(1, "ana's")], { identity: null }), 1];
    await call(1, "tab-old", "applyPatch", value);
    expect((await local(store, "list", null)) ?? []).toEqual([]);
    const { server } = await call(2, "tab-new", "load", [], { l: "" });
    await call(3, "tab-new", "applyPatch", value, { l: server });
    expect(await local(store, "list", null)).toEqual(["ana's"]);
  });

  it("a newer tab that said goodbye and calls on without naming a server is still no tab of 0.12.2: what it stores is kept", async () => {
    const store = storage()();
    await store.load();
    const listeners = new Set<(e: { data: unknown }) => void>();
    const answers: any[] = [];
    const served = serveStorage(store, { postMessage: (m) => void answers.push(m), addEventListener: (_, l) => void listeners.add(l), removeEventListener: (_, l) => void listeners.delete(l) }, { address: "leader" });
    cleanups.push(() => served.stop());
    const say = (m: object) => listeners.forEach((l) => l({ data: { ember: "offline/1", from: "tab", ...m } }));
    say({ k: "req", id: 1, to: "leader", op: "load", a: [], l: "" });
    say({ k: "bye" });
    say({ k: "req", id: 2, to: "leader", op: "applyPatch", a: [upd("list", [row(1, "ana's")], { identity: ana }), 1] });
    await vi.waitFor(() => expect(answers.find((m) => m.k === "res" && m.id === 2)?.ok).toBe(true));
    expect(await local(store, "list", ana)).toEqual(["ana's"]);
  });

  it("two tabs, two people, one leader: open watches run again as their own user, and no message carries a row to the other", async () => {
    const store = storage()();
    await store.load();
    const ends = new Set<{ id: string; got: any[]; fire(m: unknown): void }>();
    const bus = (id: string): Endpoint & { got: any[] } => {
      const ls = new Set<(e: { data: unknown }) => void>();
      const me = { id, got: [] as any[], fire: (data: unknown) => ls.forEach((l) => l({ data })) };
      ends.add(me);
      return Object.assign(me, {
        postMessage: (m: unknown) => {
          const data = structuredClone(m);
          for (const e of ends) if (e !== me) queueMicrotask(() => (e.got.push(data), e.fire(data)));
        },
        addEventListener: (_: "message", l: (e: { data: unknown }) => void) => void ls.add(l),
        removeEventListener: (_: "message", l: (e: { data: unknown }) => void) => void ls.delete(l),
      });
    };
    const served = serveStorage(store, bus("leader"), { address: "leader" });
    cleanups.push(() => served.stop());
    const tab = async (id: string) => {
      const end = bus(id);
      const t = new RemoteStorage(end, { id, to: "leader" });
      cleanups.push(() => t.close());
      await t.load();
      return { t, end };
    };
    const [a, b] = [await tab("tab-ana"), await tab("tab-bob")];
    const showed = { ana: [] as unknown[], bob: [] as unknown[] };
    const watch = (t: RemoteStorage, who: LocalIdentity, out: unknown[]) => cleanups.push(t.watchQueryLocally(req("list", who), (r) => out.push(r && (r.value as any[]).map((d) => d.body))));
    await a.t.applyPatch(upd("latest", [row(1, "ana's")], { args: { channel: "a", n: 5 }, identity: ana }));
    watch(a.t, ana, showed.ana);
    await a.t.flush();
    expect(showed.ana).toEqual([["ana's"]]);
    watch(b.t, bob, showed.bob);
    await b.t.flush();
    await b.t.applyPatch(upd("latest", [row(2, "bob's")], { args: { channel: "a", n: 5 }, identity: bob }));
    await b.t.flush();
    await sleep(10);
    expect(showed.bob[0]).toEqual([]);
    // (Her watch runs over a shard of his now: nothing of hers is left, and what is his goes before it runs.)
    expect(showed.ana.flat().includes("bob's")).toBe(false);
    expect(showed.bob.flat().includes("ana's")).toBe(false);
    const to = (id: string, got: any[]) => got.flatMap((m) => (m.k === "batch" ? m.m : [m])).filter((m) => m.to === undefined || m.to === id);
    // (Each one's own calls go to the leader, over the channel that every tab hears: `k: "req"`.)
    const answers = (id: string, end: { got: any[] }) => JSON.stringify(to(id, end.got).filter((m) => m.k !== "req"));
    expect(answers("tab-bob", b.end)).not.toContain("ana's");
    expect(answers("tab-ana", a.end)).not.toContain("bob's");
  });
});

describe("whose a value is, before the client knows it", () => {
  const LIST = unsafeRef<"query">("messages:list");
  /** One storage, whose updates are written down as `whose: what`, and a server where each one has a row of their own. */
  const setup = (may: (who: string | null) => boolean = () => true, publicly = () => "public") => {
    const b = backend("sqlite");
    cleanups.push(b.cleanup);
    const stored: string[] = [];
    const make = () => {
      const s = b.make({ schema, queries: offlineQueries });
      const applyPatch = s.applyPatch.bind(s);
      s.applyPatch = (u) => (stored.push(`${u.ownerUnknown ? "?" : (u.identity?.subject ?? "visitor")}: ${(u.value as any[]).map((d) => d.body).join()}`), applyPatch(u));
      cleanups.push(() => s.close().catch(() => undefined));
      return s;
    };
    const srv = new FakeEmberServer({
      ident: true,
      verify: (t) => ({ subject: subjectOf(t) }),
      mutations: { "t:bump": (db) => void db.insert("t", {}) },
      queries: {
        "messages:list": (db, _args, ctx) => {
          db.all("t");
          const who = ctx.identity?.subject ?? null;
          if (!may(who)) throw new FakeFunctionError("forbidden", "not yours");
          return [row(1, who ? `${who}'s` : publicly())];
        },
      },
    });
    const next = async (who: Who) => {
      const c = client(srv, make(), who, false);
      if (who === null) c.setAuth(undefined);
      else await (c as any).fetchToken();
      const shown = await seen(c, "list");
      await finish(c);
      return shown;
    };
    return { srv, make, stored, next };
  };
  const late = () => {
    let come!: (token: string | null) => void;
    const token = new Promise<string | null>((r) => (come = r));
    return { auth: () => token, come };
  };
  const rendered = async (srv: FakeEmberServer, who: Who) => {
    const c = client(srv, memoryStorage({ schema }), who);
    const h = await c.fetchForHydration(LIST, A);
    c.close();
    return JSON.parse(JSON.stringify(h)) as typeof h;
  };

  it("a page rendered on the server is nobody's until the shard answers who it is for, and then theirs, unchanged as it is", async () => {
    for (const last of [null, bob]) {
      for (const closes of [true, false]) {
        const { srv, make, stored, next } = setup();
        const before = make();
        await before.load();
        await before.setIdentity(last);
        await before.close();
        const { auth, come } = late();
        const c = client(srv, make(), null, true, { auth });
        c.hydrate(await rendered(srv, "ana"));
        const shown: string[] = [];
        c.subscribe(LIST, A, {}, (s) => shown.push(text(s)));
        await c.ready();
        await sleep(10);
        expect([shown, stored]).toEqual([["server: ana's"], []]);
        if (!closes) {
          come(jwt("ana"));
          await vi.waitFor(() => expect(stored).toEqual(["ana: ana's"]));
        }
        await finish(c);
        nothingOfHers(await next(last ? "bob" : null));
        if (!closes && !last) expect(await next("ana")).toEqual(["local: ana's"]);
      }
    }
  });

  it("nor is it anybody's under a token that does not say who it is: the shard answers first", async () => {
    const { srv, make, stored } = setup();
    const { auth, come } = late();
    const c = client(srv, make(), null, true, { auth });
    c.hydrate(await rendered(srv, "opaque-carl"));
    c.subscribe(LIST, A, {}, () => {});
    await c.ready();
    await sleep(5);
    expect(stored).toEqual([]);
    come("opaque-carl");
    await vi.waitFor(() => expect(stored).toEqual(["?: carl's"]));
    await finish(c);
    // The page may be somebody else's than the token's, which is known already.
    const other = setup();
    const d = client(other.srv, other.make(), "opaque-dora");
    await (d as any).fetchToken();
    await d.ready();
    d.hydrate(await rendered(other.srv, "opaque-carl"));
    d.subscribe(LIST, A, {}, () => {});
    await vi.waitFor(() => expect(other.stored.length).toBeGreaterThan(0));
    await finish(d);
    expect(other.stored).toEqual(["?: dora's"]);
  });

  it("what comes while a sign-in has no answer yet is not stored: its answer is", async () => {
    let body = "public";
    const { srv, make, stored } = setup(undefined, () => body);
    const c = client(srv, make(), null);
    const shown: string[] = [];
    c.subscribe(LIST, A, {}, (s) => shown.push(text(s)));
    await vi.waitFor(() => expect(shown.at(-1)).toBe("server: public"));
    const socket = srv.open(SHARD).at(-1)!;
    // The `auth` is on its way.
    socket.holdIncoming();
    c.setAuth(async () => jwt("ana"));
    await sleep(5);
    body = "public, edited";
    srv.mutateDirect(SHARD, "t:bump");
    await sleep(5);
    expect(stored).toEqual(["visitor: public"]);
    socket.releaseIncoming();
    await vi.waitFor(() => expect(shown.at(-1)).toBe("server: ana's"));
    await finish(c);
    expect(stored).toEqual(["visitor: public", "ana: ana's"]);
  });

  it("a query refused until its user signed in: the first value is that user's, not a visitor's", async () => {
    // By `setAuth`, and by a source that answered null before.
    for (const same of [false, true]) {
      const { srv, make, stored, next } = setup((who) => who !== null);
      let token: string | null = null;
      const c = client(srv, make(), null, true, same ? { auth: async () => token } : {});
      const shown: string[] = [];
      c.subscribe(LIST, A, {}, (s) => shown.push(text(s)));
      await vi.waitFor(() => expect(shown.at(-1)).toBe("error"));
      token = jwt("ana");
      if (same) await (c as any).reauthAll();
      else c.setAuth(async () => token);
      await vi.waitFor(() => expect(shown.at(-1)).toBe("server: ana's"));
      await finish(c);
      expect(stored).toEqual(["ana: ana's"]);
      nothingOfHers(await next(null));
    }
  });

  it("a public query that refuses who signed in, and allows it later: that value is theirs", async () => {
    let member = false;
    const { srv, make, stored, next } = setup((who) => who === null || member);
    const c = client(srv, make(), null);
    const shown: string[] = [];
    c.subscribe(LIST, A, {}, (s) => shown.push(text(s)));
    await vi.waitFor(() => expect(shown.at(-1)).toBe("server: public"));
    c.setAuth(async () => jwt("ana"));
    await vi.waitFor(() => expect(shown.at(-1)).toBe("error"));
    member = true;
    srv.mutateDirect(SHARD, "t:bump");
    await vi.waitFor(() => expect(shown.at(-1)).toBe("server: ana's"));
    await finish(c);
    expect(stored).toEqual(["visitor: public", "ana: ana's"]);
    nothingOfHers(await next(null));
  });

  it("a token that does not say who it is, no network: `setAuth(undefined)` takes what is on the screen from the device away", async () => {
    const b = backend("memory");
    cleanups.push(b.cleanup);
    const make = () => b.make({ schema, queries: offlineQueries });
    const before = make();
    await before.applyPatch({ ...upd("list", [row(1, "carl's")]), ownerUnknown: true });
    await before.applyPatch(upd("latest", [row(2, "public")], { args: { channel: "a", n: 5 }, identity: null }));
    await before.close();
    const c = client(new FakeEmberServer({ queries: {}, mutations: {} }), make(), null, false);
    const [shown, publicly]: [string[], string[]] = [[], []];
    c.subscribe(LIST, A, {}, (s) => shown.push(text(s)));
    c.subscribe(unsafeRef("messages:latest"), { channel: "a", n: 5 }, {}, (s) => publicly.push(text(s)));
    await vi.waitFor(() => expect(shown.at(-1)).toContain("carl's"));
    const from = shown.length;
    c.setAuth(undefined);
    expect(shown.at(-1)).toBe("loading");
    await sleep(5);
    await c.flushStorage();
    await sleep(5);
    expect(shown.slice(from).filter((x) => x.includes("carl"))).toEqual([]);
    expect(publicly.at(-1)).toContain("public");
    await finish(c);
  });

  /** A client whose source and network the test moves, as the page of an app. */
  const moving = (srv: FakeEmberServer, store: StorageAdapter, first: Who) => {
    const now = { token: null as string | null, online: true };
    const told = new Set<(s: "online" | "offline") => void>();
    const is = (who: Who) => (now.token = who ? (who.includes("-") ? who : jwt(who)) : null);
    is(first);
    const c = client(srv, store, null, true, { auth: async () => now.token, backoff: { initialMs: 1, maxMs: 2 }, connectivity: { isOnline: () => now.online, subscribe: (f) => (told.add(f as never), () => void told.delete(f as never)) } });
    const says = async (who: Who) => {
      is(who);
      await (c as any).reauthAll().catch(() => undefined);
      await sleep(5);
    };
    const network = async (online: boolean) => {
      now.online = online;
      for (const f of told) f(online ? "online" : "offline");
      if (!online) for (const s of srv.open(SHARD)) s.drop();
      await sleep(5);
    };
    return { c, says, network };
  };

  it.each([[null], ["opaque-carl"]])("no network: the source takes back one whose token does not say who it is; the open query, a new one and the next start show nothing of theirs (it began with %s)", async (first) => {
    const { srv, make, next } = setup();
    const { c, says, network } = moving(srv, make(), first);
    const [open, late]: [string[], string[]] = [[], []];
    c.subscribe(LIST, A, {}, (s) => open.push(text(s)));
    await vi.waitFor(() => expect(open.at(-1)).toContain("server: "));
    await says("opaque-carl");
    await vi.waitFor(() => expect(open.at(-1)).toBe("server: carl's"));
    await network(false);
    const from = open.length;
    await says(null);
    c.subscribe(LIST, A, {}, (s) => late.push(text(s)));
    await sleep(5);
    expect([...open.slice(from), ...late].filter((x) => x.includes("carl"))).toEqual([]);
    expect(open.at(-1)).toBe("local: ");
    await finish(c);
    expect((await next(null)).filter((x) => x.includes("carl"))).toEqual([]);
  });

  it.each(["the same source", "another source"])("no network: %s says that nobody is signed in any more, without `setAuth(undefined)`, after one whose token does not say who it is", async (which) => {
    const { srv, make, next } = setup();
    const { c, says, network } = moving(srv, make(), "opaque-carl");
    const [open, late]: [string[], string[]] = [[], []];
    c.subscribe(LIST, A, {}, (s) => open.push(text(s)));
    await vi.waitFor(() => expect(open.at(-1)).toBe("server: carl's"));
    await network(false);
    const from = open.length;
    if (which === "the same source") await says(null);
    else {
      // (Replaced once more before the first one has answered.)
      c.setAuth(() => new Promise(() => {}));
      c.setAuth(async () => null);
      await (c as any).fetchToken();
    }
    c.subscribe(LIST, A, {}, (s) => late.push(text(s)));
    await vi.waitFor(() => expect([open.at(-1), late.at(-1)]).toEqual(["local: ", "local: "]));
    expect([...open.slice(from), ...late].filter((x) => x.includes("carl"))).toEqual([]);
    await finish(c);
    expect((await next(null)).filter((x) => x.includes("carl"))).toEqual([]);
  });

  it("no network: a component that subscribes right before the sign-out is not shown the page of who signed out, whenever that is", async () => {
    // (How far the read of the storage has come: turns of the microtask queue.)
    for (let turns = 0; turns < 20; turns++) {
      const { srv, make } = setup();
      const { c, network } = moving(srv, make(), "opaque-carl");
      c.subscribe(LIST, A, {}, () => {});
      await vi.waitFor(() => expect(c.localQueryResult(LIST, A)?.value).toBeDefined(), { interval: 1 });
      await c.flushStorage();
      await network(false);
      const shown: string[] = [];
      // (Another query, over the same rows.)
      c.subscribe(unsafeRef("messages:latest"), { channel: "a", n: 5 }, {}, (s) => shown.push(text(s)));
      for (let i = 0; i < turns; i++) await null;
      const from = shown.length;
      c.setAuth(undefined);
      await vi.waitFor(() => expect(shown.at(-1)).toBe("local: "), { interval: 1 });
      expect([turns, shown.slice(from).filter((x) => x.includes("carl"))]).toEqual([turns, []]);
      await finish(c);
    }
  });

  it.each(["ana", "opaque-carl"])("the source answers null for a moment (%s): a write that waits goes out as theirs, once, and a named user's pages stay on the device", async (who) => {
    const ran: string[] = [];
    const s = setup();
    const srv = new FakeEmberServer({ ident: true, verify: (t) => ({ subject: subjectOf(t) }), mutations: { "messages:send": (_db, _a, ctx) => void ran.push(ctx.identity?.subject ?? "visitor") }, queries: { "messages:list": (_db, _a, ctx) => [row(1, `${ctx.identity?.subject ?? "visitor"}'s`)] } });
    const store = s.make();
    const { c, says, network } = moving(srv, store, who);
    const shown: string[] = [];
    c.subscribe(LIST, A, {}, (x) => shown.push(text(x)));
    await vi.waitFor(() => expect(shown.at(-1)).toContain("server: "));
    await network(false);
    const sent = c.mutation(unsafeRef<"mutation">("messages:send"), {});
    await says(null);
    expect((await store.persistPending.load()).length).toBe(1);
    await says(who);
    expect(shown.at(-1)).toBe(who === "ana" ? "local: ana's" : "local: ");
    await network(true);
    await sent;
    expect(ran).toEqual([subjectOf(who.includes("-") ? who : jwt(who))]);
    await finish(c);
  });

  it("signed out and the storage closed in the same turn: the sign-out is stored, and the next start is nobody's", async () => {
    const { srv, make, stored } = setup();
    const store = make();
    const c = client(srv, store, "ana");
    c.subscribe(LIST, A, {}, () => {});
    await vi.waitFor(() => expect(stored).toEqual(["ana: ana's"]));
    await c.flushStorage();
    c.setAuth(undefined);
    c.close();
    await store.close();
    expect(await make().load()).toEqual({ identity: null });
  });

  it("one person in two orgs, and a query that let them in later in the second: its value is not taken for the first one's at the next start", async () => {
    const org = (name: string) => jwt("ana", { org: name });
    let open = false;
    const srv = new FakeEmberServer({
      ident: true,
      verify: (t) => ({ subject: `ana in ${JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()).org}` }),
      mutations: { "t:bump": (db) => void db.insert("t", {}) },
      queries: {
        "messages:list": (db, _args, ctx) => {
          db.all("t");
          if (ctx.identity!.subject === "ana in two" && !open) throw new FakeFunctionError("forbidden", "not yet");
          // (Many rows that are the same, so that a change comes as a `patch`.)
          return [row(1, ctx.identity!.subject), ...[2, 3, 4, 5, 6].map((i) => row(i, "the same"))];
        },
      },
    });
    for (const registered of [offlineQueries, {}]) {
      open = false;
      const b = backend("sqlite");
      cleanups.push(b.cleanup);
      const make = () => b.make({ schema, queries: registered });
      let token = org("one");
      const c = client(srv, make(), null, true, { auth: async () => token });
      const shown: string[] = [];
      const firstRow = (s: QuerySnapshot) => (s.status === "success" ? (s.value as any[])[0].body : s.status);
      c.subscribe(LIST, A, {}, (s) => shown.push(firstRow(s)));
      await vi.waitFor(() => expect(shown.at(-1)).toBe("ana in one"));
      token = org("two");
      await (c as any).reauthAll();
      await vi.waitFor(() => expect(shown.at(-1)).toBe("error"));
      open = true;
      srv.mutateDirect(SHARD, "t:bump", {});
      await vi.waitFor(() => expect(shown.at(-1)).toBe("ana in two"));
      await finish(c);
      // The next page is opened in the first org.
      const next = client(srv, make(), null, true, { auth: async () => org("one") });
      const online: string[] = [];
      next.subscribe(LIST, A, {}, (s) => s.status === "success" && s.source === undefined && online.push(firstRow(s)));
      await vi.waitFor(() => expect(online.length).toBeGreaterThan(0));
      await sleep(5);
      expect([...new Set(online)]).toEqual(["ana in one"]);
      await finish(next);
    }
  });

  it("a token that does not say who it is, before the storage was read: nothing runs as the user in it, and it is told", async () => {
    const { srv, make } = setup();
    const before = make();
    await before.setIdentity(ana);
    await before.applyPatch(upd("list", [row(1, "ana's")], { identity: ana }));
    await before.close();
    const store = make();
    const load = store.load.bind(store);
    let read!: () => void;
    const gate = new Promise<void>((r) => (read = r));
    store.load = () => gate.then(load);
    const c = client(srv, store, "opaque-carl", false);
    await (c as any).fetchToken();
    read();
    nothingOfHers(await seen(c, "list"));
    await c.flushStorage();
    expect(await make().load()).toEqual({ identity: null });
  });
});

describe.each(["memory", "sqlite", "indexeddb"] as const)("a visitor's value over a user's row: %s", (kind) => {
  const L = { channel: "a", n: 5 };
  const versioned = { version: 5, epoch: "E", ik: "k" };
  const setup = (more: object = {}) => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    return () => {
      const s = b.make({ schema, queries, ...more });
      cleanups.push(() => s.close().catch(() => undefined));
      return s;
    };
  };
  const turns = async (s: OfflineStore) => {
    await s.setIdentity(ana);
    await s.applyPatch(upd("list", [row(1, "ana's")], { ...versioned, identity: ana }));
    await s.setIdentity(null);
    await s.applyPatch(upd("latest", [row(1, "public")], { ...versioned, args: L, identity: null }));
    await s.setIdentity(ana);
  };

  it("the user's own value is written again when it comes, at the same version", async () => {
    const make = setup();
    const s = make();
    await turns(s);
    await s.applyPatch(upd("list", [row(1, "ana's")], { ...versioned, identity: ana }));
    expect(await local(s, "list", ana)).toEqual(["ana's"]);
    await s.close();
    expect(await local(make(), "list", ana)).toEqual(["ana's"]);
  });

  it("until then, what is left of it is not offered as what the server sent at that version", async () => {
    // (Not registered, so not run: the stored value is what is shown.)
    const make = setup({ queries: {}, sync: [{ query: unsafeRef("messages:list"), args: A }, { query: unsafeRef("messages:latest"), args: L }] });
    const s = make();
    await turns(s);
    for (const at of [s, make()]) {
      if (at !== s) await s.close();
      const r = await at.runQueryLocally(req("list", ana));
      expect([r?.version, r?.epoch, r?.ik]).toEqual([undefined, undefined, undefined]);
    }
  });
});

describe("a burst, and a drop that fails", () => {
  const setup = (kind: "memory" | "sqlite" = "memory") => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    return () => {
      const s = b.make({ schema, queries });
      cleanups.push(() => s.close().catch(() => undefined));
      return s;
    };
  };
  const B = { channel: "b" };

  it("every value of a burst makes room, not only the first", async () => {
    const s = setup()();
    await s.applyPatch(upd("list", [row(1, "public")], { identity: null }));
    await s.setIdentity(ana);
    await Promise.all([s.applyPatch(upd("list", [row(2, "ana's 2", { channel: "b" })], { args: B, identity: ana })), s.applyPatch(upd("latest", [row(1, "ana's 1")], { args: { channel: "a", n: 5 }, identity: ana }))]);
    expect([...(s as any).records.values()].map((r) => r.owner)).toEqual([ownerKey(ana), ownerKey(ana)]);
  });

  it("where room cannot be made, the value is not stored", async () => {
    const make = setup();
    const s = make();
    await s.applyPatch(upd("list", [row(1, "public")], { identity: null }));
    await s.setIdentity(ana);
    const commit = io(s).commit.bind(io(s));
    let fail = true;
    io(s).commit = (shard, c) => {
      if (fail && c.drop) throw new Error("disk full");
      return commit(shard, c);
    };
    await expect(s.applyPatch(upd("latest", [row(1, "ana's")], { args: { channel: "a", n: 5 }, identity: ana }))).rejects.toThrow("disk full");
    fail = false;
    await s.setIdentity(null);
    expect(await local(s, "list", null)).toEqual(["public"]);
  });

  it("a visitor's value and one that does not say whose it is, together: they share no row, and the visitor keeps none of it", async () => {
    const s = setup()();
    await s.load();
    await Promise.all([s.applyPatch(upd("list", [row(1, "public")], { identity: null })), s.applyPatch(upd("latest", [row(1, "carl's")], { args: { channel: "a", n: 5 }, ownerUnknown: true }))]);
    expect([...(s as any).records.values()].map((r) => r.owner)).toEqual(["?"]);
    await s.setIdentity(null);
    expect(await local(s, "list", null)).toEqual([]);
  });

  it("what nobody known left in a shard that is not read yet goes at its first use, and the visitor's query runs", async () => {
    const make = setup("sqlite");
    const before = make();
    await before.applyPatch(upd("latest", [row(1, "carl's")], { args: { channel: "a", n: 5 }, ownerUnknown: true }));
    await before.close();
    const s = make();
    await s.setIdentity(null);
    expect(await s.runQueryLocally(req("list", null))).toMatchObject({ value: [], source: "local" });
  });
});

describe("a store that 0.12.2 wrote (expo-sqlite)", () => {
  // test/fixtures/store-0.12.2.json: the database files (gzip, base64) of an app with this schema, made with the code of
  // that version. "ana": she was online, then queued a message without a network. "anaThenBob": and then he signed in online.
  const files = JSON.parse(readFileSync(new URL("./fixtures/store-0.12.2.json", import.meta.url), "utf8")) as Record<"ana" | "anaThenBob", Record<string, string>>;
  const device = (of: keyof typeof files) => {
    const dir = mkdtempSync(join(tmpdir(), "ember-0122-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, data] of Object.entries(files[of])) writeFileSync(join(dir, name), gunzipSync(Buffer.from(data, "base64")));
    return () => {
      const s = expoSqliteStorage({ schema, queries: offlineQueries, name: "app", openDatabaseSync: (n) => new NodeExpoDatabase(join(dir, n)) });
      cleanups.push(() => s.close().catch(() => undefined));
      return s;
    };
  };
  const ANAS = "local: ana's 0, ana's 1, ana's 2";

  it("after the update the signed-in user has all of it, from a cold start without a network, before and after the token is known", async () => {
    const make = device("ana");
    for (const auth of [async () => jwt("ana"), async () => Promise.reject(new Error("no network")), undefined]) {
      const c = client(server(), make(), null, false, auth ? { auth } : {});
      expect(await seen(c, "list")).toEqual([ANAS]);
      expect(await seen(c, "count", {})).toEqual(["cache: 4"]);
      expect((await io((c as any).offline as OfflineStore).loadPending()).map((p) => [p.args.body, p.identity])).toEqual([["queued", ana]]);
      await finish(c);
    }
  });

  it("the app clears at sign-out, and another user signs in: as before", async () => {
    const make = device("ana");
    const store = make();
    const c = client(server(), store, "ana");
    await seen(c, "list", { channel: "b" });
    c.setAuth(undefined);
    await store.clear();
    c.setAuth(async () => jwt("bob"));
    nothingOfHers(await all(c));
    await finish(c);
    nothingOfHers(await all(client(server(), make(), "bob", false)));
  });

  it("two people had used it, and nothing was cleared: who is signed in reads their own", async () => {
    const make = device("anaThenBob");
    const c = client(server(), make(), "bob", false);
    expect(await seen(c, "list")).toEqual(["local: "]);
    expect(await seen(c, "list", { channel: "b" })).toEqual(["local: bob's"]);
  });
});
