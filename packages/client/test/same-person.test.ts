// `setAuth(source, { samePerson: true })` (#1056): another token source of whoever is signed in. What is on the screen stays,
// calls wait for the new token, and what the app said is checked: an answer for somebody else empties everything, as ever.
// And `otherPerson` (#1122): nothing of the one before stays, and nobody is signed out for it.
// (auth-walk.test.ts walks both at random, among everything else that changes who is signed in.)
import { describe, expect, it, vi } from "vitest";
import { FUNCTION_SHARD, makeFunctionReference, MemoryPendingStorage, mutateOverHttp, unsafeRef, watchAuth, watchClaim, type EmberClientOptions, type EmberError, type FunctionReference, type OnShardLike } from "../src/index.ts";
import { holdOpening, makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

type Claims = { sub: string; org?: string; iat?: number };
const jwt = (c: Claims) => `x.${Buffer.from(JSON.stringify({ exp: 4_000_000_000, ...c })).toString("base64url")}.y`;
const read = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as Claims;
const mine = unsafeRef<"query">("users:mine");
const send = unsafeRef<"mutation">("messages:send");
type Claimed = OnShardLike<{ kind: "org"; fromClaim: "org" }>;
const claimed = <F>(name: string): F => Object.assign(makeFunctionReference(name), { [FUNCTION_SHARD]: { kind: "org", fromClaim: "org" } }) as F;
const list = claimed<FunctionReference<"query", "public", {}, string, never> & Claimed>("notes:list");
const add = claimed<FunctionReference<"mutation", "public", { body: string }, string, never> & Claimed>("notes:add");

const never = () => new Promise<string>(() => {});
/** A source that answers when the test says so. */
function later() {
  let answer!: (t: string | null) => void;
  let fail!: (e: Error) => void;
  const said = new Promise<string | null>((r, x) => ((answer = r), (fail = x)));
  return { source: () => said, answer, fail };
}
const server = () => {
  const who = (ctx: { identity: { subject: string; claims?: Record<string, unknown> } | null }) => `${ctx.identity?.subject ?? "nobody"}@${String(ctx.identity?.claims?.org ?? "-")}`;
  return messagesServer({
    ident: true,
    query: true,
    ephemeral: true,
    verify: (t) => (t.startsWith("sess-") ? { subject: t.slice(5) } : { subject: read(t).sub, claims: { org: read(t).org } }),
    queries: { "users:mine": (_db, _args, ctx) => who(ctx), "notes:list": (_db, _args, ctx) => `${ctx.shard} ${who(ctx)}` },
    mutations: { "messages:send": (db, { as }, ctx) => db.insert("messages", { as, by: who(ctx) }), "notes:add": (db, { body }, ctx) => db.insert("notes", { body, by: who(ctx) }) },
  });
};
const ended = (p: Promise<unknown>) => p.then(() => "ran", (e: EmberError) => e.code);

/** Ana, signed in to org a, with everything on the screen; what is told from then on. */
async function ana(opts: Partial<EmberClientOptions> = {}) {
  const s = server();
  const c = makeClient(s, { auth: () => jwt({ sub: "ana", org: "a" }), onError: () => {}, ...opts });
  const [auth, org] = [watchAuth(c), watchClaim(c, "org")];
  const shown = { mine: [] as unknown[], list: [] as unknown[], org: [] as unknown[], auth: [] as unknown[] };
  c.subscribe(mine, {}, {}, (x) => void shown.mine.push(x.value ?? x.status));
  c.subscribe(list, {}, {}, (x) => void shown.list.push(x.value ?? x.status));
  await until(() => shown.mine.at(-1) === "ana@a" && shown.list.at(-1) === "org:a ana@a");
  const told: string[] = [];
  c.onIdentityChange(() => void told.push("identity"));
  c.onAccessChange(() => void told.push("access"));
  auth.subscribe(() => void (auth.getSnapshot().status === "authenticated" || shown.auth.push(auth.getSnapshot().status)));
  org.subscribe(() => void shown.org.push(org.getSnapshot().value));
  for (const l of Object.values(shown)) l.length = 0;
  return { s, c, auth, org, shown, told, same: (source: () => string | null | Promise<string | null>) => c.setAuth(source, { samePerson: true }) };
}

describe("another person (`otherPerson`, #1122)", () => {
  const other = (x: Awaited<ReturnType<typeof ana>>, source: () => Promise<string | null>) => x.c.setAuth(source, { otherPerson: true });
  /** Writes of somebody else, which ana's subscriptions are told of. */
  const writes = async (x: Awaited<ReturnType<typeof ana>>) => {
    for (const shard of [SHARD, "org:a"]) for (let i = 0; i < 2; i++) x.s.mutateDirect(shard, shard === SHARD ? "messages:send" : "notes:add", { as: "eva", body: "eva" });
    await tick(5);
  };

  it.each(["bob", "ana"])("nothing of ana's stays, and nothing is signed out in between; the source then answers for %s", async (who) => {
    const x = await ana();
    const next = later();
    // An app's own listener, which reads at once.
    const read: unknown[] = [];
    x.c.onIdentityChange(() => void x.c.query(mine, {}).then((v) => read.push(v)));
    other(x, next.source);
    // A `fromAuth` subscription waits for the claim: "not signed in" would be thrown at the screen.
    expect([x.shown.mine, x.shown.list, x.shown.auth]).toEqual([["loading"], ["loading"], ["loading"]]);
    await writes(x);
    const late: unknown[] = [];
    x.c.subscribe(mine, {}, {}, (v) => void late.push(v.value ?? v.status));
    x.c.subscribe(list, {}, {}, (v) => void late.push(v.value ?? v.status));
    await writes(x);
    expect([x.c.localQueryResult(mine, {})?.value, x.c.localQueryResult(list, {})?.value, late.filter((v) => v !== "loading"), read]).toEqual([undefined, undefined, [], []]);
    next.answer(jwt({ sub: who, org: "a", iat: 1 }));
    await until(() => x.shown.mine.at(-1) === `${who}@a` && x.shown.list.at(-1) === `org:a ${who}@a` && read.length);
    expect([x.shown, read]).toEqual([{ mine: ["loading", `${who}@a`], list: ["loading", `org:a ${who}@a`], org: [undefined, "a"], auth: ["loading"] }, [`${who}@a`]]);
    expect(x.s.httpRequests.filter((r) => !r.authorization)).toEqual([]);
    x.c.close();
  });

  it("what else the device has stays: the stored user is not signed out, nor is a plugin told so", async () => {
    const [signedOut, cleared] = [[] as string[], [] as string[]];
    const snapshots = { get: () => undefined, set: () => {}, clear: () => void cleared.push("snapshots") };
    const x = await ana({ snapshotCache: snapshots as never, plugins: [{ name: "p", session: (e: string) => void signedOut.push(e) }] as never });
    signedOut.length = 0;
    other(x, never);
    expect([signedOut, cleared]).toEqual([["identityChanged"], []]);
    x.c.close();
  });

  it("her mutations that wait show nothing more, and go out as hers or not at all", async () => {
    const x = await ana();
    x.s.holdMutations(SHARD);
    const hers = ended(x.c.mutation(send, { as: "ana" }, { optimisticUpdate: (store) => store.setQuery(mine, {}, "ana optimistic") }));
    expect(x.shown.mine).toEqual(["ana optimistic"]);
    const next = later();
    other(x, next.source);
    await writes(x);
    expect([x.shown.mine, x.c.localQueryResult(mine, {})?.value]).toEqual([["ana optimistic", "loading"], undefined]);
    next.answer(jwt({ sub: "bob", org: "a" }));
    await until(() => x.shown.mine.at(-1) === "bob@a");
    x.s.releaseMutations(SHARD);
    await hers;
    expect(x.s.rows(SHARD, "messages").filter((m) => m.as === "ana" && m.by !== "ana@a")).toEqual([]);
    x.c.close();
  });

  it("nor does an optimistic value of hers stay in a query that still loads, or a list of who is in a room", async () => {
    const s = server();
    const [c, eva] = ["ana", "eva"].map((sub) => makeClient(s, { auth: () => jwt({ sub, org: "a" }), onError: () => {} })) as [ReturnType<typeof makeClient>, ReturnType<typeof makeClient>];
    eva.channel("r");
    const room = c.channel("r");
    await until(() => room.members().length === 2);
    const seen: unknown[] = [];
    const see = (v: { value?: unknown; status: string }) => void seen.push(v.value ?? v.status);
    // (Nothing else is on the screen: what is dropped with it would take the optimistic value along.)
    c.subscribe(mine, {}, {}, see);
    void ended(c.mutation(send, { as: "ana" }, { optimisticUpdate: (store) => store.setQuery(mine, {}, "ana's draft") }));
    expect(seen).toEqual(["ana's draft"]);
    let told = 0;
    room.onChange(() => void told++);
    c.setAuth(never, { otherPerson: true });
    c.subscribe(mine, {}, {}, see);
    await tick(5);
    expect([seen, c.localQueryResult(mine, {})?.value]).toEqual([["ana's draft", "loading"], undefined]);
    expect([room.members(), c.channel("r").members(), told > 0]).toEqual([[], [], true]);
    for (const x of [c, eva]) x.close();
  });

  it("a client that has no source yet: what the device stored of the last user leaves the screen", async () => {
    const storage = { load: async () => ({ identity: { subject: "ana" } }), persistPending: new MemoryPendingStorage(), applyPatch: () => {}, setIdentity: () => {}, runQueryLocally: async (r: { identity?: { subject: string } | null }) => (r.identity ? { value: `${r.identity.subject}'s`, source: "cache" as const } : undefined) };
    const c = makeClient(server(), { storage: storage as never, connectivity: { isOnline: () => false, subscribe: () => () => {} } });
    const seen: unknown[] = [];
    c.subscribe(mine, {}, {}, (v) => void seen.push(v.value ?? v.status));
    await until(() => seen.at(-1) === "ana's");
    // (A cache over the client, as `ember-react-query`, empties itself when it is told.)
    let told = 0;
    c.onIdentityChange(() => void told++);
    c.setAuth(never, { otherPerson: true });
    await tick(5);
    expect([seen, told]).toEqual([["ana's", "loading"], 1]);
    c.close();
  });

  it("said with `samePerson`, it is another person", async () => {
    const x = await ana();
    x.c.setAuth(never, { samePerson: true, otherPerson: true });
    expect([x.shown.mine, x.shown.list]).toEqual([["loading"], ["loading"]]);
    x.c.close();
  });
});

describe("the same person", () => {
  it("another organization: the screen stays until the shard answers, what the claim routes moves, and a call made meanwhile goes to the new one", async () => {
    const x = await ana();
    const b = later();
    x.same(b.source);
    const calls = [ended(x.c.mutation(add, { body: "socket" })), ended(mutateOverHttp(x.c, add, { body: "http" })), x.c.query(mine, {}), ended(x.c.mutation(send, { as: "ana" }))];
    await tick(5);
    expect(x.shown).toEqual({ mine: [], list: [], org: [], auth: [] });
    expect([x.auth.getSnapshot(), x.org.getSnapshot()]).toEqual([{ status: "authenticated", refreshing: true }, { status: "known", value: "a" }]);
    expect([x.s.rows("org:a", "notes"), x.s.rows("org:b", "notes"), x.s.rows(SHARD, "messages")]).toEqual([[], [], []]);
    b.answer(jwt({ sub: "ana", org: "b" }));
    expect(await Promise.all(calls)).toEqual(["ran", "ran", "ana@b", "ran"]);
    await until(() => x.shown.mine.length && x.shown.list.at(-1) === "org:b ana@b");
    expect(x.shown).toEqual({ mine: ["ana@b"], list: ["loading", "org:b ana@b"], org: ["b"], auth: [] });
    expect([x.s.rows("org:a", "notes"), x.s.rows("org:b", "notes").map((n) => n.by), x.s.rows(SHARD, "messages").map((m) => m.by)]).toEqual([[], ["ana@b", "ana@b"], ["ana@b"]]);
    expect([x.told, x.auth.getSnapshot()]).toEqual([["access"], { status: "authenticated", refreshing: false }]);
    x.c.close();
  });

  it("a token that grants the same: nothing on the screen changes, nobody is told, and the sockets have it", async () => {
    const x = await ana({ unsubscribeGraceMs: 60_000 });
    x.c.subscribe(mine, { k: 1 }, {}, () => {})();
    await until(() => x.s.subscriptionCount(SHARD) === 2);
    const next = jwt({ sub: "ana", org: "a", iat: 2 });
    const [scope, epoch] = [x.c.identityScope(list), x.c.authEpoch];
    x.same(() => next);
    // (What a hook keeps while it waits for a value is under this.)
    expect([x.c.identityScope(list), x.c.authEpoch]).toEqual([scope, epoch]);
    await until(() => x.s.open(SHARD)[0]!.sent.some((m) => m !== "ping" && m.t === "auth" && m.token === next));
    await tick(5);
    expect([x.shown, x.told]).toEqual([{ mine: [], list: [], org: [], auth: [] }, []]);
    // Also what waited out its grace.
    expect(x.s.subscriptionCount(SHARD)).toBe(2);
    x.c.close();
  });

  it("twice, and the first never answers: what waited goes on with the second", async () => {
    const x = await ana();
    x.same(never);
    const calls = [ended(x.c.mutation(add, { body: "1" })), ended(mutateOverHttp(x.c, send, { as: "ana" })), x.c.query(mine, {}, { transport: "http" })];
    await tick(5);
    x.same(() => jwt({ sub: "ana", org: "c" }));
    expect(await Promise.all(calls)).toEqual(["ran", "ran", "ana@c"]);
    expect(x.s.rows("org:c", "notes")).toHaveLength(1);
    expect(x.told).toEqual(["access"]);
    x.c.close();
  });

  it("what the source before was asked, and says after it, is not used", async () => {
    let asked: boolean | undefined;
    const old = later();
    const x = await ana({ auth: () => (asked === undefined ? jwt({ sub: "ana", org: "a" }) : ((asked = true), old.source())) });
    asked = false;
    x.s.expireAuth(SHARD);
    await until(() => asked);
    const b = later();
    x.same(b.source);
    old.answer(jwt({ sub: "ana", org: "old" }));
    await tick(5);
    expect(x.org.getSnapshot().value).toBe("a");
    b.answer(jwt({ sub: "ana", org: "b" }));
    await until(() => x.shown.list.at(-1) === "org:b ana@b" && x.shown.mine.at(-1) === "ana@b");
    expect([x.shown.org, x.told, x.auth.getSnapshot().refreshing]).toEqual([["b"], ["access"], false]);
    x.c.close();
  });

  it("a source that fails: the screen stays, a write is not sent, and it is asked again by itself", async () => {
    const x = await ana();
    let fails = true;
    let asked = 0;
    vi.useFakeTimers();
    x.same(() => (asked++, fails ? Promise.reject(new Error("offline")) : jwt({ sub: "ana", org: "b" })));
    expect(await ended(mutateOverHttp(x.c, send, { as: "ana" }))).toBe("auth_failed");
    expect(await ended(x.c.mutation(add, { body: "1" }))).toBe("auth_failed");
    // Mounted meanwhile: it waits, and is no error.
    const statuses: string[] = [];
    const before = asked;
    x.c.subscribe(list, { k: 1 } as never, {}, (q) => void statuses.push(q.status));
    for (let i = 0; i < 5; i++) x.c.localQueryResult(list, { k: 2 } as never);
    // (Not at every render: the retry is on its way.)
    expect([asked, x.shown]).toEqual([before, { mine: [], list: [], org: [], auth: [] }]);
    fails = false;
    // (With the backoff of the failures so far.)
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect([x.shown.list.at(-1), statuses.at(-1)]).toEqual(["org:b ana@b", "success"]);
    expect([statuses.includes("error"), x.told]).toEqual([false, ["access"]]);
    x.c.close();
  });

  it("a source that fails with nothing on the screen: what is mounted after it has its value once the source answers", async () => {
    const s = server();
    const c = makeClient(s, { auth: () => jwt({ sub: "ana", org: "a" }), onError: () => {} });
    expect(await c.query(mine, {}, { transport: "http" })).toBe("ana@a");
    vi.useFakeTimers();
    let fails = true;
    c.setAuth(() => (fails ? Promise.reject(new Error("offline")) : jwt({ sub: "ana", org: "b" })), { samePerson: true });
    await vi.advanceTimersByTimeAsync(5);
    c.subscribe(list, {}, {}, () => {});
    fails = false;
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    expect(c.localQueryResult(list, {}).value).toBe("org:b ana@b");
    c.close();
  });

  it("a socket that opens meanwhile says hello with the token of before, and shows nobody's values", async () => {
    const x = await ana();
    const open = holdOpening(x.s);
    x.s.dropAll(SHARD);
    const ws = () => x.s.history.at(-1)!;
    await until(() => ws().shard === SHARD && ws().readyState === 0);
    await tick(5);
    const b = later();
    x.same(b.source);
    open();
    await until(() => ws().sent.length);
    expect(ws().sent[0]).toMatchObject({ t: "hello", token: jwt({ sub: "ana", org: "a" }) });
    // It is hers, and serves her.
    x.c.subscribe(mine, { k: 1 }, {}, () => {});
    await until(() => x.c.localQueryResult(mine, { k: 1 }).value === "ana@a");
    b.answer(jwt({ sub: "ana", org: "b" }));
    await until(() => x.shown.mine.at(-1) === "ana@b");
    expect(x.shown.mine).toEqual(["ana@b"]);
    x.c.close();
  });

  it("so does one opened with its token in the upgrade, when the source is replaced as that token comes", async () => {
    let told = false;
    const x = await ana({ tokenInUpgrade: true, auth: () => jwt({ sub: "ana", org: "a", iat: told ? 2 : 1 }) });
    const offers: string[][] = [];
    const Real = x.s.WebSocket;
    const b = later();
    // Told of the token before the socket that waits for it goes on.
    const off = x.auth.subscribe(() => undefined);
    const { authWatchers } = x.c as unknown as { authWatchers: Set<() => void> };
    authWatchers.add(() => void (told && (told = false, x.same(b.source))));
    (x.c as unknown as { WS: unknown }).WS = class extends Real {
      constructor(url: string, protocols?: string[]) {
        super(url);
        offers.push(protocols ?? []);
      }
    };
    told = true;
    x.s.dropAll(SHARD);
    await until(() => offers.length);
    expect(offers[0]!.some((p) => p.includes(jwt({ sub: "ana", org: "a", iat: 2 })))).toBe(true);
    off();
    x.c.close();
  });

  it("a channel stays joined, with its members", async () => {
    const x = await ana();
    const room = x.c.channel<string, number>("room:1", { state: 1 });
    await until(() => room.status() === "joined" && room.members().length === 1);
    const seen: string[] = [];
    room.onChange(() => void seen.push(`${room.status()} ${room.members().length}`));
    const next = jwt({ sub: "ana", org: "a", iat: 2 });
    x.same(() => next);
    await until(() => x.s.open(SHARD)[0]!.sent.some((m) => m !== "ping" && m.t === "auth" && m.token === next));
    await tick(5);
    // (Told, as of any renewed token.)
    expect(seen.filter((v) => v !== "joined 1")).toEqual([]);
    x.c.close();
  });
});

describe("it was not the same person", () => {
  for (const to of ["bob", null] as const)
    it(`the source answers for ${to ?? "nobody"}: nothing of ana's stays, everybody is told, and none of her calls runs as somebody else`, async () => {
      const x = await ana();
      const b = later();
      x.same(b.source);
      const calls = [ended(x.c.mutation(send, { as: "ana" })), ended(mutateOverHttp(x.c, send, { as: "ana" })), ended(x.c.query(mine, {}, { transport: "http" }))];
      await tick(5);
      // The moment that it answers: before any shard does.
      let atOnce: unknown[] = [];
      x.c.onIdentityChange(() => (atOnce = [x.c.localQueryResult(mine, {}).value, x.c.localQueryResult(list, {}).value]));
      b.answer(to && jwt({ sub: to, org: "a" }));
      await until(() => x.shown.mine.at(-1) === `${to ?? "nobody"}@${to ? "a" : "-"}`);
      expect(atOnce).toEqual([undefined, undefined]);
      expect(x.told).toEqual(["identity"]);
      expect(await Promise.all(calls.slice(1))).toEqual(["identity_changed", "identity_changed"]);
      // (Signed out, a write over the socket waits for her.)
      expect(await Promise.race([calls[0], tick(5)])).toBe(to ? "identity_changed" : undefined);
      expect(x.s.rows(SHARD, "messages")).toEqual([]);
      expect([...x.shown.mine, ...x.shown.list].filter((v) => /ana/.test(String(v)))).toEqual([]);
      x.c.close();
    });
});

describe("it was not the same person: a call whose shard waits for the claim", () => {
  const bob = jwt({ sub: "bob", org: "z" });
  it.each([["somebody else", bob], ["a token that does not say whose it is", "sess-bob"], ["nobody", null]])("does not go to the shard of %s", async (_, token) => {
    const x = await ana();
    const b = later();
    x.same(b.source);
    const calls = [x.c.mutation(add, { body: "socket" }), mutateOverHttp(x.c, add, { body: "http" }), x.c.query(list, {}), x.c.fetchForHydration(list, {})].map(ended);
    const plain = ended(x.c.query(mine, {}, { transport: "http" }));
    await tick(5);
    b.answer(token);
    const said = await Promise.all(calls);
    expect(said).toEqual(token ? Array(4).fill("identity_changed") : Array(4).fill(said[0]));
    expect(await plain).toBe("identity_changed");
    expect([said.includes("ran"), ["org:a", "org:z"].flatMap((o) => x.s.rows(o, "notes"))]).toEqual([false, []]);
    x.c.close();
  });

  it("nor when a second source of hers answers for them", async () => {
    const x = await ana();
    x.same(never);
    const call = ended(x.c.mutation(add, { body: "1" }));
    await tick(5);
    x.same(() => bob);
    expect([await call, x.s.rows("org:z", "notes")]).toEqual(["identity_changed", []]);
    x.c.close();
  });
});

describe("a source whose answer no longer says who is signed in", () => {
  it.each([["the same source", false], ["another one of the same person", true]])("%s: what was kept outside the client is told of it, once, and again when somebody is named", async (_, another) => {
    let token = jwt({ sub: "ana", org: "a" });
    const x = await ana({ auth: () => token });
    const told: number[] = [];
    for (const next of ["sess-bob", "sess-bob2", jwt({ sub: "ana", org: "a", iat: 3 })]) {
      token = next;
      if (another) x.same(() => token);
      else x.s.expireAuth(SHARD);
      await until(() => x.s.open(SHARD).at(-1)?.sent.some((m) => m !== "ping" && m.t === "auth" && m.token === next));
      told.push(x.told.length);
    }
    // (From a token that does not say, `samePerson` counts for nothing: each `setAuth` tells.)
    expect(told).toEqual(another ? [1, 2, 3] : [1, 1, 2]);
    x.c.close();
  });
});

it("a mutation that is called as the source stops naming her is not hers", async () => {
  let token = jwt({ sub: "ana", org: "a" });
  const x = await ana({ auth: () => token });
  let call: Promise<string> | undefined;
  x.c.onIdentityChange(() => (call ??= ended(x.c.mutation(send, { as: "whoever" }))));
  token = "sess-bob";
  x.s.expireAuth(SHARD);
  await until(() => call);
  expect([await call, x.s.rows(SHARD, "messages").map((m) => m.by)]).toEqual(["ran", ["bob@-"]]);
  x.c.close();
});

describe("where nothing says who is signed in, it counts for nothing: everything goes at once", () => {
  const next = () => jwt({ sub: "ana", org: "a", iat: 2 });
  it("a token that does not say whose it is", async () => {
    const s = server();
    const c = makeClient(s, { auth: () => "sess-ana" });
    c.subscribe(mine, {}, {}, () => {});
    await until(() => c.localQueryResult(mine, {}).value === "ana@-");
    const told: string[] = [];
    c.onIdentityChange(() => void told.push("identity"));
    c.setAuth(never, { samePerson: true });
    expect([told, watchAuth(c).getSnapshot().status]).toEqual([["identity"], "loading"]);
    c.close();
  });

  it("a source that has not answered, after one of somebody else", async () => {
    const x = await ana();
    x.c.setAuth(never);
    x.told.length = 0;
    x.same(never);
    expect([x.told, x.auth.getSnapshot().status, x.org.getSnapshot().status]).toEqual([["identity"], "loading", "loading"]);
    x.c.close();
  });

  it("a token that the server refused", async () => {
    const x = await ana();
    x.s.expireAuth(SHARD);
    await until(() => x.auth.getSnapshot().status === "refused");
    x.told.length = 0;
    x.same(never);
    expect([x.told, x.auth.getSnapshot().status]).toEqual([["identity"], "loading"]);
    x.c.close();
  });

  it("nobody is signed in, or no longer is", async () => {
    const x = await ana();
    x.c.clearAuth();
    x.told.length = 0;
    const b = later();
    x.same(b.source);
    expect(x.auth.getSnapshot().status).toBe("loading");
    b.answer(next());
    await until(() => x.shown.mine.at(-1) === "ana@a");
    // A replacement that is not one ends it, also of the same function.
    const org = watchClaim(x.c, "org");
    x.same(never);
    x.told.length = 0;
    expect(org.getSnapshot()).toEqual({ status: "known", value: "a" });
    x.c.setAuth(never);
    expect([x.auth.getSnapshot().status, org.getSnapshot().status, x.told]).toEqual(["loading", "loading", ["identity"]]);
    x.c.close();
  });
});
