// A phone that starts with no network, a call made then, the app killed before anybody could say whose session it is: the
// call goes out as the user of that session once they are back, and never as the next one to sign in on that phone.
import { describe, expect, it, vi } from "vitest";
import { keyValueSnapshotCache, unsafeRef } from "@freecorps/ember-client";
import { FakeEmberServer } from "../../client/src/testing.ts";
import { AsyncStoragePendingStorage, createEmberAuthClient, createEmberClient, memoryTokenStore } from "../src/index.ts";
import { fakeAsyncStorage } from "./fakes.ts";

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "");
const jwt = (sub: string) => `${b64({})}.${b64({ sub, exp: 4e9 })}.s`;
const add = unsafeRef<"mutation">("notes:add");
const list = unsafeRef<"query">("notes:list");
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function phone() {
  const server = new FakeEmberServer({
    ident: true,
    verify: (t) => ({ subject: (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub }),
    queries: { "notes:list": (db) => db.all("notes") },
    mutations: { "notes:add": (db, { body }, ctx) => db.insert("notes", { body, by: ctx.identity?.subject ?? null }) },
  });
  const storage = fakeAsyncStorage();
  const memory = memoryTokenStore("sess-ana");
  /** How many reads of the secure store fail from now on. */
  let failing = 0;
  /** What the next read, or write, of the secure store waits for, once it knows what it answers. */
  const slow: { get?: Promise<void> | undefined; set?: Promise<void> | undefined; noWrites?: boolean } = {};
  const tokenStore = {
    get: async () => {
      if (failing > 0 && failing--) throw new Error("keychain is locked");
      const token = await memory.get();
      const until = slow.get;
      slow.get = undefined;
      await until;
      return token;
    },
    set: async (token: string) => {
      const refused = slow.noWrites;
      await slow.set;
      if (refused) throw new Error("keychain is locked");
      await memory.set(token);
    },
    clear: async () => {
      await slow.set;
      await memory.clear();
    },
  };
  const live = new Set(["sess-ana"]);
  let online = true;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Network request failed");
    const path = new URL(String(input)).pathname.replace("/api/auth", "");
    const session = (init?.headers as Record<string, string> | undefined)?.authorization?.slice(7) ?? "";
    const json = (status: number, body: unknown, headers = {}) => new Response(JSON.stringify(body), { status, headers });
    if (path === "/sign-in/email") {
      const id = (JSON.parse(String(init!.body)) as { email: string }).email.split("@")[0]!;
      live.add(`sess-${id}`);
      return json(200, { token: `sess-${id}`, user: { id } }, { "set-auth-token": `sess-${id}` });
    }
    if (!live.has(session)) return path === "/get-session" ? json(200, null) : json(401, { code: "UNAUTHORIZED" });
    const user = session.slice(5);
    return path === "/token" ? json(200, { token: jwt(user) }) : json(200, { user: { id: user }, session: {} });
  }) as typeof globalThis.fetch;
  return {
    storage,
    slow,
    notes: () => server.rows("org:a", "notes").map((r) => `${String(r.body)}:${String(r.by)}`),
    network(up: boolean) {
      online = up;
      server.refuseConnections = up ? 0 : 1e6;
    },
    failReads: (n: number) => void (failing = n),
    endSession: () => live.delete("sess-ana"),
    app() {
      const auth = createEmberAuthClient({ url: "https://app.example.com", fetch, tokenStore, grantStore: false });
      const client = createEmberClient({ snapshotCache: keyValueSnapshotCache(storage as never, { tabs: null }), url: "https://ember.test", auth, storage: new AsyncStoragePendingStorage(storage), connectivity: null, WebSocket: server.WebSocket, fetch, defaultShard: "org:a", heartbeat: false, httpFirst: false, backoff: { initialMs: 5, maxMs: 20 }, onError: () => {} });
      return { auth, client };
    },
    /** Signed in once, then the app is started with no network, `body` is written, and the app is killed. */
    async wrote(body: string) {
      const before = this.app();
      await before.client.mutation(add, { body: "first" });
      before.client.close();
      this.network(false);
      const { client } = this.app();
      client.mutation(add, { body }).catch(() => {});
      await tick(60);
      client.close();
    },
  };
}

it("the same user, back online", async () => {
  const p = phone();
  await p.wrote("offline");
  p.network(true);
  const { client } = p.app();
  await client.mutation(add, { body: "last" });
  await tick(20);
  expect(p.notes()).toEqual(["first:ana", "offline:ana", "last:ana"]);
  client.close();
});

it.each([true, false])("the session ended meanwhile and somebody else signs in (back online before that: %s)", async (first) => {
  const p = phone();
  await p.wrote("offline");
  p.endSession();
  const { auth, client } = p.app();
  await tick(30);
  p.network(true);
  if (first) await tick(100);
  await auth.signInEmail({ email: "bob@x.dev", password: "pw" });
  await client.mutation(add, { body: "of bob" });
  await tick(50);
  expect(p.notes()).toEqual(["first:ana", "of bob:bob"]);
  expect([...p.storage.map.keys()].filter((k) => k.includes("pending"))).toEqual([]);
  client.close();
});

it.each([1, 3])("the secure store cannot be read at the start (%s times): nobody is signed out, and nothing of theirs goes", async (times) => {
  const p = phone();
  const before = p.app();
  before.client.subscribe(list, {}, {}, () => {});
  await before.client.mutation(add, { body: "first" });
  const cached = () => [...p.storage.map].some(([k, v]) => k.startsWith("ember:snap:") && v.includes("first"));
  await vi.waitFor(() => expect(cached()).toBe(true), { timeout: 2_000 });
  before.client.close();
  const last = () => p.storage.map.get("ember:lastUser");
  expect([cached(), last()]).toEqual([true, JSON.stringify({ subject: "ana" })]);

  p.failReads(times);
  const { auth, client } = p.app();
  const states: string[] = [];
  auth.subscribe(() => states.push(auth.getState().status));
  client.subscribe(list, {}, {}, () => {});
  const second = client.mutation(add, { body: "second" });
  await auth.ready();
  expect([auth.getState().status, cached(), last()]).toEqual(["loading", true, JSON.stringify({ subject: "ana" })]);
  await second;
  expect(p.notes()).toEqual(["first:ana", "second:ana"]);
  expect(states).not.toContain("signedOut");
  expect(cached()).toBe(true);
  client.close();
});

it("while it cannot be read, somebody may sign in, or out", async () => {
  const p = phone();
  p.failReads(1e6);
  const { auth, client } = p.app();
  await auth.ready();
  await expect(auth.fetchToken()).rejects.toThrow("keychain");
  await expect(auth.getSession()).rejects.toThrow("keychain");
  await auth.signInEmail({ email: "bob@x.dev", password: "pw" });
  await client.mutation(add, { body: "of bob" });
  // Read at last: too late, bob is who is signed in.
  p.failReads(0);
  await tick(300);
  expect([p.notes(), auth.getState().status]).toEqual([["of bob:bob"], "signedIn"]);
  client.close();
  p.failReads(1e6);
  const next = p.app();
  await next.auth.signOut();
  expect([next.auth.getState().status, await next.auth.fetchToken()]).toEqual(["signedOut", null]);
  next.client.close();
});

/** A read of the store that has ana's session in hand, and answers when it is told to. */
async function lateRead() {
  const p = phone();
  p.failReads(1);
  let answer!: () => void;
  p.slow.get = new Promise((r) => (answer = r));
  const { auth, client } = p.app();
  await auth.ready();
  const read = auth.fetchToken().catch(() => null);
  await tick(5);
  return { p, auth, client, answer, read };
}

it.each(["before", "after"])("a read that was on its way when somebody else signs in is void (it answers %s the store has the new session)", async (when) => {
  const { p, auth, client, answer, read } = await lateRead();
  let written!: () => void;
  p.slow.set = new Promise((r) => (written = r));
  const statuses: string[] = [];
  auth.subscribe(() => statuses.push(`${auth.getState().status} ${auth.getState().user?.id ?? "?"}`));
  // (Its own read fails: it does not know of ana.)
  p.failReads(1);
  const signIn = auth.signInEmail({ email: "bob@x.dev", password: "pw" });
  await tick(5);
  if (when === "before") (answer(), await tick(5));
  written();
  await signIn;
  answer();
  await read;
  await tick(5);
  expect([auth.getState(), await auth.getSessionToken(), await auth.fetchToken()]).toEqual([{ status: "signedIn", user: { id: "bob" } }, "sess-bob", jwt("bob")]);
  expect(statuses.filter((x) => x.includes("ana"))).toEqual([]);
  client.close();
});

it.each(["before", "after"])("nor does it undo a sign-out (it answers %s the store is empty)", async (when) => {
  const { p, auth, client, answer, read } = await lateRead();
  let written!: () => void;
  p.slow.set = new Promise((r) => (written = r));
  p.failReads(1);
  const out = auth.signOut();
  await tick(5);
  if (when === "before") (answer(), await tick(5));
  written();
  await out;
  answer();
  await read;
  await tick(5);
  expect([auth.getState().status, await auth.getSessionToken(), await auth.fetchToken()]).toEqual(["signedOut", null, null]);
  client.close();
});

it("the store that always fails: the app sees why, a sign-in that cannot be stored changes nothing, and signing out ends it", async () => {
  const p = phone();
  p.failReads(1e6);
  p.slow.noWrites = true;
  const { auth, client } = p.app();
  const heard = vi.fn();
  auth.subscribe(heard);
  await auth.ready();
  expect(auth.getState()).toMatchObject({ status: "loading", error: { message: "keychain is locked" } });
  await expect(auth.signInEmail({ email: "bob@x.dev", password: "pw" })).rejects.toThrow("keychain");
  await expect(auth.fetchToken()).rejects.toThrow("keychain");
  expect(auth.getState()).toMatchObject({ status: "loading", error: { message: "keychain is locked" } });
  // Nothing goes with the session that was refused a place.
  expect((await auth.request("/get-session")).data).toBeNull();
  // (Told once of the same failure.)
  expect(heard.mock.calls.length).toBeLessThanOrEqual(1);
  // It works again: ana, who never signed out.
  p.failReads(0);
  p.slow.noWrites = false;
  expect(await auth.fetchToken()).toBe(jwt("ana"));
  expect(auth.getState()).toMatchObject({ status: "signedIn" });
  client.close();

  p.failReads(1e6);
  const next = p.app();
  await next.auth.ready();
  await next.auth.signOut();
  expect(next.auth.getState()).toEqual({ status: "signedOut", user: null });
  next.client.close();
});

describe("a sign-in that the store refuses, on a phone that knows who is signed in", () => {
  it.each(["ana", null])("changes nothing (%s)", async (who) => {
    const p = phone();
    const { auth, client } = p.app();
    if (who) await client.mutation(add, { body: "before" });
    else await auth.signOut();
    const token = who && jwt(who);
    expect(await auth.fetchToken()).toBe(token);
    const { status } = auth.getState();
    const told = vi.fn();
    auth.onIdentityChange(told);
    let refuse!: () => void;
    p.slow.set = new Promise((r) => (refuse = r));
    p.slow.noWrites = true;
    const signIn = auth.signInEmail({ email: "bob@x.dev", password: "pw" });
    const refused = expect(signIn).rejects.toThrow("keychain");
    await tick(5);
    // Nor while the store has not said it yet: whoever asks waits.
    const meanwhile = Promise.all([auth.fetchToken({ fresh: true }), auth.getSession(), auth.getSessionToken()]);
    await tick(5);
    refuse();
    await refused;
    const session = who && `sess-${who}`;
    expect(await meanwhile).toEqual([token, who && { user: { id: who }, session: {} }, session]);
    expect([await auth.fetchToken(), await auth.getSessionToken(), auth.getState().status, auth.getState().user?.id ?? null]).toEqual([token, session, status, who]);
    expect(told).not.toHaveBeenCalled();
    if (who) {
      await client.mutation(add, { body: "after" });
      expect(p.notes()).toEqual(["before:ana", "after:ana"]);
    }
    client.close();
  });

  it("two at once: neither is left behind", async () => {
    const p = phone();
    const { auth, client } = p.app();
    expect(await auth.fetchToken()).toBe(jwt("ana"));
    p.slow.noWrites = true;
    const both = ["bob", "eve"].map((name) => auth.signInEmail({ email: `${name}@x.dev`, password: "pw" }));
    expect((await Promise.allSettled(both)).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect([await auth.getSessionToken(), await auth.fetchToken()]).toEqual(["sess-ana", jwt("ana")]);
    client.close();
  });

  it("a sign-out while the store takes a sign-in comes after it", async () => {
    const p = phone();
    const { auth, client } = p.app();
    await auth.fetchToken();
    let written!: () => void;
    p.slow.set = new Promise((r) => (written = r));
    const signIn = auth.signInEmail({ email: "bob@x.dev", password: "pw" });
    await tick(5);
    const out = auth.signOut();
    await tick(5);
    written();
    await Promise.all([signIn, out]);
    expect([auth.getState().status, await auth.fetchToken()]).toEqual(["signedOut", null]);
    client.close();
    const next = p.app();
    expect([await next.auth.fetchToken(), next.auth.getState().status]).toEqual([null, "signedOut"]);
    next.client.close();
  });
});
