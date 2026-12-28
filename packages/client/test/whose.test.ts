// Whom a value on the screen is for, and as whose it is kept, when that is not said with it: after an error, over HTTP,
// from a server render, under a token that does not say who it is. (`packages/offline/test/client-walk.test.ts` walks all
// of it at random; `test/workerd/identity.workerd.test.ts` has the first on the real shard.)
import { describe, expect, it } from "vitest";
import { MemoryPendingStorage, memorySnapshotCache, unsafeRef, watchPaginatedQuery, type EmberClient, type EmberClientOptions, type QuerySnapshot, type QueryUpdate, type StorageAdapter } from "../src/index.ts";
import { FakeEmberServer, FakeFunctionError, type FakeSocket } from "../src/testing.ts";
import { gate, makeClient, SHARD, tick, until } from "./helpers.ts";

const jwt = (sub: string, org?: string) => `x.${Buffer.from(JSON.stringify({ sub, org, exp: 4_000_000_000 })).toString("base64url")}.y`;
const whoIs = (t: string): string => {
  if (!t.startsWith("x.")) return t;
  const { sub, org } = JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string; org?: string };
  return org ? `${sub} in ${org}` : sub;
};
const page = unsafeRef<"query">("app:page");
const other = unsafeRef<"query">("app:other");

/** `app:page` says whose it is, and refuses who is in `refused`. */
function server(refused = new Set<string>()) {
  return new FakeEmberServer({
    ident: true,
    verify: (t) => ({ subject: whoIs(t) }),
    mutations: { "app:write": (db) => void db.insert("t", {}) },
    queries: {
      "app:page": (db, _args, ctx) => {
        db.all("t");
        const who = ctx.identity?.subject ?? "a visitor";
        if (refused.has(who)) throw new FakeFunctionError("forbidden", "not now");
        return [`for ${who}`, "and more that is the same for all of them", "and more", "and more"];
      },
      "app:other": (db, _args, ctx) => db.all("t").length + (ctx.identity?.subject ?? ""),
    },
  });
}
const write = (s: FakeEmberServer) => void s.mutateDirect(SHARD, "app:write", {});
const first = (s: QuerySnapshot) => (s.status === "success" ? `${s.source ?? "server"}: ${(s.value as string[])[0]}` : s.status);
const watch = (c: EmberClient) => {
  const seen: string[] = [];
  c.subscribe(page, {}, {}, (s) => seen.push(first(s)));
  return seen;
};
/** The source is asked again, as a timer or another shard's socket does. */
const ask = (c: EmberClient) => (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
const kinds: Array<[string, () => Partial<EmberClientOptions>]> = [["no option", () => ({})], ["snapshotCache", () => ({ snapshotCache: memorySnapshotCache() })]];

describe.each(kinds)("a query refused them and then let them in: whoever comes next is not told that it is theirs (%s)", (_, options) => {
  it.each([
    ["signed out, a token that does not say who it is, signed out", null, "carl", "carl", "a visitor"],
    ["one person: an org, another org, back", jwt("ana", "one"), jwt("ana", "two"), "ana in two", "ana in one"],
  ])("%s", async (_name, before, then, them, next) => {
    for (const drop of [false, true]) {
      const refused = new Set([them]);
      const s = server(refused);
      let token = before;
      const c = makeClient(s, { auth: async () => token, ...options() });
      const seen = watch(c);
      c.subscribe(other, {}, {}, () => {});
      await until(() => seen.at(-1) === `server: for ${next}`);
      token = then;
      await ask(c);
      await until(() => seen.at(-1) === "error");
      refused.clear();
      write(s);
      await until(() => seen.at(-1) === `server: for ${them}`);
      token = before;
      const from = seen.length;
      if (drop) for (const ws of s.open(SHARD)) ws.drop();
      else await ask(c);
      await until(() => seen.at(-1) === `server: for ${next}` && seen.length > from);
      await tick(10);
      // (Of hers in the other org what was on the screen stays until the shard answers.)
      expect(seen.slice(from).filter((x) => x === `server: for ${them}` && them === "carl")).toEqual([]);
      write(s);
      await tick(10);
      expect([drop, seen.at(-1)]).toEqual([drop, `server: for ${next}`]);
      c.close();
    }
  });
});

it.each(["the source", "setAuth"])("HTTP first: an answer for a token that does not say who it is comes when nobody is signed in any more (%s): not shown, not kept", async (how) => {
  const s = server();
  const { opened, open } = gate();
  const cache = memorySnapshotCache();
  const kept: unknown[] = [];
  const set = cache.set.bind(cache);
  cache.set = (id, key, e) => (kept.push([id, e.value]), set(id, key, e));
  // (The socket never opens: only HTTP answers.)
  class Never {
    readyState = 0;
    send() {}
    close() {}
  }
  let asked = 0;
  let token: string | null = "carl";
  const c = makeClient(s, {
    auth: async () => token,
    snapshotCache: cache,
    httpFirst: true,
    WebSocket: Never as unknown as typeof s.WebSocket,
    fetch: (async (url: string, init: RequestInit) => {
      const res = await s.fetch(url, init);
      asked++;
      await opened;
      return res;
    }) as typeof fetch,
  });
  const seen = watch(c);
  await until(() => asked === 1);
  token = null;
  if (how === "setAuth") c.setAuth(async () => null);
  await ask(c);
  open();
  await tick(20);
  expect(seen.filter((x) => x.includes("carl"))).toEqual([]);
  expect(kept.filter((x) => JSON.stringify(x).includes("carl"))).toEqual([]);
  c.close();
});

it("a query that had failed in the shard comes back for a visitor while ana's `auth` is on its way: not kept as hers", async () => {
  const s = server();
  let token: string | null = null;
  const cache = memorySnapshotCache();
  const kept: Array<[string, string]> = [];
  const set = cache.set.bind(cache);
  cache.set = (id, key, e) => (kept.push([id, (e.value as string[])[0]!]), set(id, key, e));
  const c = makeClient(s, { auth: async () => token, snapshotCache: cache });
  const seen = watch(c);
  await until(() => seen.at(-1) === "server: for a visitor");
  const [ws] = s.open(SHARD) as [FakeSocket];
  const snap = ws.received.find((m) => m !== "pong" && m.t === "snap") as { qid: string; version: number };
  const say = (m: object) => ws.deliver(JSON.stringify(m));
  say({ t: "err", qid: snap.qid, code: "Error", message: "broke" });
  await until(() => seen.at(-1) === "error");
  // Her `auth` does not reach the shard yet, which sends the query's value whole, as at its next write.
  ws.holdIncoming();
  token = jwt("ana");
  await ask(c);
  say({ ...snap, version: snap.version + 1 });
  await tick(20);
  ws.releaseIncoming();
  await until(() => seen.at(-1) === "server: for ana");
  await tick(10);
  expect(kept.filter(([id, value]) => (id === "anon") !== (value === "for a visitor"))).toEqual([]);
  expect(kept.at(-1)).toEqual(["u\u0000\u0000ana", "for ana"]);
  c.close();
});

describe("without a network, somebody else signs in: what was there goes from the screen", () => {
  /** A page rendered for `token`, open in a client that has no network. */
  const rendered = async (token: string) => {
    const s = server();
    const renderer = makeClient(s, { auth: async () => token });
    const h = await renderer.fetchForHydration(page, {});
    renderer.close();
    const source = { token: token as string | null };
    const c = makeClient(s, { auth: async () => source.token, connectivity: { isOnline: () => false, subscribe: () => () => {} } });
    c.hydrate(JSON.parse(JSON.stringify(h)) as typeof h);
    return { c, source };
  };
  it.each([
    ["ana's page, then bob", jwt("ana"), jwt("bob"), "ana"],
    ["ana's page, then nobody", jwt("ana"), null, "ana"],
    ["ana's page, then a token that does not say who it is", jwt("ana"), "carl", "ana"],
    ["a page for such a token, then ana", "carl", jwt("ana"), "carl"],
    ["a page for such a token, then nobody", "carl", null, "carl"],
  ])("%s", async (_, token, next, whose) => {
    for (const how of ["the source", "setAuth"]) {
      const { c, source } = await rendered(token);
      const seen = watch(c);
      await ask(c);
      expect(seen.at(-1)).toBe(`server: for ${whose}`);
      source.token = next;
      if (how === "setAuth") c.setAuth(async () => next);
      await ask(c);
      await tick(5);
      expect([how, seen.at(-1)]).toEqual([how, "loading"]);
      // Nor is it there for a component that comes now, also one of a query that was not on the screen.
      expect(watch(c).at(-1) ?? "loading").toBe("loading");
      c.close();

      const late = await rendered(token);
      await ask(late.c);
      late.source.token = next;
      if (how === "setAuth") late.c.setAuth(async () => next);
      await ask(late.c);
      expect(watch(late.c).at(-1) ?? "loading").toBe("loading");
      late.c.close();
    }
  });

  it("who is signed in keeps theirs when the token is renewed", async () => {
    const { c, source } = await rendered(jwt("ana"));
    const seen = watch(c);
    await ask(c);
    source.token = `${jwt("ana")}2`;
    await ask(c);
    c.setAuth(async () => jwt("ana"));
    await ask(c);
    await tick(5);
    expect(seen).toEqual(["server: for ana"]);
    c.close();
  });
});

it("a list's next page that starts from one that came under a token that does not say who it is: not stored once nobody is signed in", async () => {
  const s = new FakeEmberServer({
    ident: true,
    verify: (t) => ({ subject: t }),
    queries: {
      "app:list": (_db, { paginationOpts: o }: { paginationOpts: { cursor: string | null; endCursor?: string } }, ctx) => {
        const from = Number(o.cursor ?? 0);
        const to = Math.min(o.endCursor ? Number(o.endCursor) : from + 2, 9);
        return { page: Array.from({ length: to - from }, (_, i) => `${ctx.identity?.subject ?? "a visitor"} ${from + i}`), isDone: to >= 9, continueCursor: String(to) };
      },
    },
  });
  const stored: QueryUpdate[] = [];
  const storage: StorageAdapter = { load: async () => {}, persistPending: new MemoryPendingStorage(), applyPatch: (u) => void stored.push(u), runQueryLocally: () => undefined };
  let token: string | null = "carl";
  const c = makeClient(s, { auth: async () => token, storage });
  const list = unsafeRef<"query">("app:list");
  watchPaginatedQuery(c, list, {}, { initialNumItems: 2 }).subscribe(() => {});
  await until(() => stored.length > 0);
  for (const ws of s.open(SHARD)) ws.holdIncoming();
  const host = (c as unknown as { pageHost(...a: unknown[]): { key(o: object): string; confirmed(k: string): unknown; listen(o: object, f: () => void, from: string): void } }).pageHost(list, {}, { initialNumItems: 2 });
  const from = [host.key({ numItems: 2, cursor: null }), host.key({ numItems: 2, cursor: null, endCursor: "2" })].find((k) => host.confirmed(k))!;
  expect(JSON.stringify(host.confirmed(from))).toContain("carl 0");
  stored.length = 0;
  token = null;
  await ask(c);
  // (It is off the screen by now, so no next page starts from it.)
  expect(host.confirmed(from)).toBeUndefined();
  host.listen({ numItems: 3, cursor: null, endCursor: "2" }, () => {}, from);
  await tick(20);
  expect(stored.filter((u) => JSON.stringify(u.value).includes("carl") && !u.ownerUnknown)).toEqual([]);
  c.close();
});

it.each([["dan, whose token does not say it either", "dan"], ["nobody", null]])("signed in with a token that does not say who it is, `setAuth(a slow source)` and the storage's `clear()`: a patch before the source answers is not stored (then %s)", async (_, next) => {
  const s = server();
  const stored = new Map<string, unknown>();
  const storage: StorageAdapter = { load: async () => {}, persistPending: new MemoryPendingStorage(), applyPatch: (u) => void stored.set(u.fn, u.value), runQueryLocally: () => undefined };
  const c = makeClient(s, { auth: async () => "carl", storage });
  const seen: unknown[] = [];
  c.subscribe(other, {}, {}, (v) => seen.push(v.status === "success" ? v.value : v.status));
  await until(() => stored.get("app:other") === "0carl");
  const { opened, open } = gate();
  c.setAuth(async () => (await opened, next));
  stored.clear();
  write(s);
  await until(() => seen.at(-1) === "1carl");
  await tick(10);
  expect([...stored.values()]).toEqual([]);
  // What the shard sends for who comes next is.
  open();
  await until(() => seen.at(-1) === `1${next ?? ""}`);
  await tick(10);
  expect([...stored.values()]).toEqual([`1${next ?? ""}`]);
  c.close();
});

it.each([["the same token", jwt("ana")], ["a renewed one", `${jwt("ana")}2`]])("signed out and in again as the same user in one turn, as a provider that mounts again does (%s): asked again, not left loading", async (_, token) => {
  const s = server();
  const c = makeClient(s, { auth: async () => jwt("ana") });
  const seen = watch(c);
  await until(() => seen.at(-1) === "server: for ana");
  c.setAuth(undefined);
  c.setAuth(async () => token);
  expect(seen.at(-1)).toBe("loading");
  await until(() => seen.at(-1) === "server: for ana");
  // Once: nothing else is asked again.
  const [ws] = s.open(SHARD) as [FakeSocket];
  expect(ws.sent.filter((m) => m !== "ping" && m.t === "sub")).toHaveLength(2);
  write(s);
  await tick(10);
  expect([seen.at(-1), s.subscriptionCount(SHARD)]).toEqual(["server: for ana", 1]);
  c.close();
});

it("a renewed token with a claim that the server's identity does not have, out and in again in one turn: the shard has nothing new to say, and the query is asked again", async () => {
  // (The client sees another claim, so it sends an `auth`. The shard sees the same caller, and answers with nothing.)
  const s = server();
  const c = makeClient(s, { auth: async () => jwt("ana") });
  const seen = watch(c);
  await until(() => seen.at(-1) === "server: for ana");
  const renewed = `x.${Buffer.from(JSON.stringify({ sub: "ana", theme: "dark", exp: 4_000_000_000 })).toString("base64url")}.y`;
  c.setAuth(undefined);
  c.setAuth(async () => renewed);
  expect(seen.at(-1)).toBe("loading");
  await until(() => s.open(SHARD)[0]!.sent.some((m) => m !== "ping" && m.t === "auth" && m.token === renewed));
  await until(() => seen.at(-1) === "server: for ana");
  c.close();
});

it.each([["the same source", false], ["setAuth", true]])("a page rendered for a token that does not say who it is, handed over once ana is signed in: not shown to her (%s)", async (_, replaced) => {
  const s = server();
  const renderer = makeClient(s, { auth: async () => "carl" });
  const h = await renderer.fetchForHydration(page, {});
  renderer.close();
  let token = "carl";
  const c = makeClient(s, { auth: async () => token, connectivity: { isOnline: () => false, subscribe: () => () => {} } });
  await ask(c);
  token = jwt("ana");
  if (replaced) c.setAuth(async () => token);
  await ask(c);
  c.hydrate(JSON.parse(JSON.stringify(h)) as typeof h);
  expect(watch(c).at(-1) ?? "loading").toBe("loading");
  c.close();
});

it("a token that does not say who it is, renewed by its source: what is on the screen stays there", async () => {
  const s = server();
  let token = "carl";
  const c = makeClient(s, { auth: async () => token });
  const seen = watch(c);
  await until(() => seen.at(-1) === "server: for carl");
  const from = seen.length;
  // (`whoIs` takes the whole text for the user, so the renewed one is told apart in what the shard sends.)
  token = "carl again";
  await ask(c);
  await until(() => seen.at(-1) === "server: for carl again");
  expect(seen.slice(from)).toEqual(["server: for carl again"]);
  c.close();
});

it("snapshotCache, no network: the source answers null after a token that does not say who it was, and the visitor's page is there again", async () => {
  const s = server();
  let token: string | null = null;
  let online = true;
  const told = new Set<(state: "online" | "offline") => void>();
  const c = makeClient(s, { auth: async () => token, snapshotCache: memorySnapshotCache(), connectivity: { isOnline: () => online, subscribe: (f) => (told.add(f as never), () => void told.delete(f as never)) } });
  const seen = watch(c);
  await until(() => seen.at(-1) === "server: for a visitor");
  token = "carl";
  await ask(c);
  await until(() => seen.at(-1) === "server: for carl");
  online = false;
  for (const f of told) f("offline");
  await tick(2);
  token = null;
  const from = seen.length;
  await ask(c);
  await until(() => seen.at(-1) === "cache: for a visitor");
  expect(seen.slice(from)).toEqual(["loading", "cache: for a visitor"]);
  c.close();
});

it.each([["ana, then bob", jwt("ana"), jwt("bob")], ["a token that does not say who it is, then ana", "carl", jwt("ana")], ["ana, then such a token", jwt("ana"), "carl"]])("a visitor's page stays on the screen until the shard answers, also when the source goes on to a second user meanwhile (%s)", async (_, one, two) => {
  const s = server();
  let token: string | null = null;
  const c = makeClient(s, { auth: async () => token });
  const seen = watch(c);
  await until(() => seen.at(-1) === "server: for a visitor");
  const [ws] = s.open(SHARD) as [FakeSocket];
  ws.holdIncoming();
  for (const next of [one, two]) {
    token = next;
    await ask(c);
    await tick(5);
  }
  expect(seen).toEqual(["server: for a visitor"]);
  ws.releaseIncoming();
  await until(() => seen.at(-1) === `server: for ${whoIs(two)}`);
  c.close();
});
