// Whose a stored mutation is after a restart, when no JWT named its user as it was called: a token that does not say whose
// it is, or a source that had not answered yet (a start with no network). It goes out as who called it, or not at all.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MemoryPendingStorage, unsafeRef, type EmberClientOptions, type PendingMutationRecord, type PendingStorage } from "../src/index.ts";
import { sha256 } from "../src/sha256.ts";
import { hashToken } from "../src/token-hash.ts";
import { gate, makeClient, messagesServer, SHARD, slowSockets, tick, until } from "./helpers.ts";

const add = unsafeRef<"mutation">("notes:add");
const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub, exp: 4e9 })).replace(/=+$/, "")}.s`;
const isJwt = (t: string) => t.split(".").length === 3;
const offline = () => {
  throw new Error("no network");
};

function setup(storage: PendingStorage = new MemoryPendingStorage()) {
  const server = messagesServer({
    verify: (t) => ({ subject: isJwt(t) ? (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub : t.split(":")[1]! }),
    mutations: { "notes:add": (db, { body }, ctx) => db.insert("notes", { body, by: ctx.identity?.subject ?? null }) },
  });
  const told: string[] = [];
  const open = (auth?: EmberClientOptions["auth"], opts: Partial<EmberClientOptions> = {}) =>
    makeClient(server, {
      storage,
      ...opts,
      onError: () => {},
      onRestoredMutationResult: (r, x) => void told.push(`${String(r.args.body)} ${x.ok ? "ok" : `${x.error.code} ${x.error.outcome}`}`),
      ...(auth && { auth }),
    });
  return {
    server,
    storage,
    told,
    open,
    notes: () => server.rows(SHARD, "notes").map((r) => `${String(r.body)}:${String(r.by)}`),
    network: (up: boolean) => void (server.refuseConnections = up ? 0 : 1e6),
    /** A session that ends with the calls still stored. */
    async session(auth: EmberClientOptions["auth"], ...bodies: string[]) {
      const c = open(auth);
      c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
      for (const body of bodies) c.mutation(add, { body }).catch(() => {});
      await tick(40);
      c.close();
    },
  };
}

describe("a token that does not say whose it is", () => {
  it("is stored as a hash, and the call goes out after a restart under that token only", async () => {
    const t = setup();
    t.network(false);
    await t.session(() => "session:ana", "one");
    const [stored] = await t.storage.load();
    expect(stored).toMatchObject({ identity: null, tokenHash: hashToken("session:ana") });
    expect(JSON.stringify(stored)).not.toContain("session:ana");
    // Not the plain hash, which a server may keep of its sessions.
    expect(stored!.tokenHash).not.toBe(createHash("sha256").update("session:ana").digest("hex"));

    t.network(true);
    const c = t.open(() => "session:ana");
    await until(() => t.told.length === 1);
    expect([t.told, t.notes()]).toEqual([["one ok"], ["one:ana"]]);
    c.close();
  });

  it.each([true, false])("the app ends right after the call (its token was known: %s): what is stored says whose it is", async (known) => {
    const t = setup();
    t.network(false);
    const puts: (string | undefined)[] = [];
    // (A hash from the platform would come after the app has ended.)
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const slow = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (a, b) => (await tick(15), digest(a, b)));
    vi.spyOn(t.storage, "put").mockImplementation((r) => void puts.push(r.tokenHash));
    const c = t.open(() => "session:ana");
    c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
    if (known) await tick(10);
    c.mutation(add, { body: "one" }).catch(() => {});
    // (Called before its source answered, it is nobody's until then.)
    if (!known) await until(() => puts.some((h) => h !== undefined));
    c.close();
    await tick(30);
    slow.mockRestore();
    expect([...new Set(puts)]).toEqual([...(known ? [] : [undefined]), hashToken("session:ana")]);
  });

  it("is dropped when another one signs in, and the app is told", async () => {
    const t = setup();
    t.network(false);
    await t.session(() => "session:ana", "one", "two");
    t.network(true);
    const c = t.open(() => "session:bob");
    await until(() => t.told.length === 2);
    expect(t.told).toEqual(["one identity_changed unknown", "two identity_changed unknown"]);
    expect(t.notes()).toEqual([]);
    await tick();
    expect(await t.storage.load()).toEqual([]);
    c.close();
  });

  it("also a source set after the client was made, and one whose first send had no answer", async () => {
    const t = setup();
    const a = t.open(() => "session:ana");
    a.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
    await until(() => t.server.subscriptionCount() === 1);
    t.server.open(SHARD)[0]!.hold();
    a.mutation(add, { body: "paid" }).catch(() => {});
    await until(() => t.notes().length === 1);
    a.close();
    const b = t.open();
    await tick(20);
    // Signed out it waits: the same token may come back.
    expect(t.told).toEqual([]);
    b.setAuth(() => "session:bob");
    await until(() => t.told.length === 1);
    expect([t.told, t.notes()]).toEqual([["paid identity_changed unknown"], ["paid:ana"]]);
    b.close();
  });

  it("is recorded again when it goes out under a later token of the same source", async () => {
    const t = setup();
    let n = 1;
    const c = t.open(() => `session:ana:${n}`, { WebSocket: slowSockets(t.server, 25) });
    c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
    await until(() => t.server.subscriptionCount() === 1);
    const put = vi.spyOn(t.storage, "put");
    const hashes: (string | undefined)[] = [];
    put.mockImplementation((r) => void hashes.push(r.tokenHash));
    t.server.expireAuth(SHARD, false);
    n = 2;
    await c.mutation(add, { body: "one" });
    await tick(20);
    expect(t.notes()).toEqual(["one:ana"]);
    expect([...new Set(hashes.filter(Boolean))]).toEqual([hashToken("session:ana:1"), hashToken("session:ana:2")]);
    c.close();
  });
});

describe("what an earlier session called goes first", () => {
  it.each(["at once", "after the token is known", "once the socket is open"])("also when the next call is made %s", async (when) => {
    const t = setup();
    t.network(false);
    await t.session(() => "session:ana", "one");
    t.network(true);
    const c = t.open(() => "session:ana");
    if (when !== "at once") await c.ready();
    if (when === "once the socket is open") {
      c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
      await until(() => t.server.open(SHARD).length);
    }
    await c.mutation(add, { body: "two" });
    expect(t.notes()).toEqual(["one:ana", "two:ana"]);
    c.close();
  });

  it("and when the token is known before the storage is read", async () => {
    const t = setup();
    t.network(false);
    await t.session(() => "session:ana", "one");
    t.network(true);
    const load = t.storage.load.bind(t.storage);
    t.storage.load = async () => (await tick(20), load());
    const c = t.open(() => "session:ana");
    await c.query(unsafeRef<"query">("messages:count"), {}).catch(() => {});
    await c.mutation(add, { body: "two" });
    expect(t.notes()).toEqual(["one:ana", "two:ana"]);
    c.close();
  });

  it("and with a source that takes the place of one that had not answered", async () => {
    const t = setup();
    t.network(false);
    await t.session(() => "session:ana", "one");
    t.network(true);
    const eve = gate();
    const c = t.open(() => eve.opened.then(() => "session:eve"));
    await tick(20);
    c.setAuth(() => "session:ana");
    eve.open();
    await c.mutation(add, { body: "two" });
    expect(t.notes()).toEqual(["one:ana", "two:ana"]);
    c.close();
  });
});

describe("a source that had not answered", () => {
  it("one user, a start with no network, a write, the app killed: it goes out once they are back", async () => {
    const t = setup();
    await t.session(() => jwt("ana"));
    t.network(false);
    await t.session(offline, "one", "two");
    expect((await t.storage.load()).map((r) => r.lastUser)).toEqual([{ subject: "ana" }, { subject: "ana" }]);
    // Again with no network: still there.
    await t.session(offline, "three");
    // (Told `closed`, as those clients closed: not sent.)
    t.told.length = 0;
    t.network(true);
    const c = t.open(() => jwt("ana"));
    await until(() => t.told.length === 3);
    expect(t.notes()).toEqual(["one:ana", "two:ana", "three:ana"]);
    c.close();
  });

  it("another user signs in instead: it is not sent, and the app is told", async () => {
    const t = setup();
    await t.session(() => jwt("ana"));
    t.network(false);
    await t.session(offline, "one");
    t.network(true);
    const c = t.open(() => jwt("bob"));
    await until(() => t.told.length === 1);
    expect([t.told, t.notes()]).toEqual([["one identity_changed unknown"], []]);
    c.close();
  });

  it.each([
    ["on the first start ever", async () => {}],
    ["after a sign-out", async (t: ReturnType<typeof setup>) => {
      const c = t.open(() => jwt("ana"));
      await c.mutation(add, { body: "zero" });
      c.setAuth(undefined);
      await tick(5);
      c.close();
    }],
    ["after a source that said nobody is signed in", async (t: ReturnType<typeof setup>) => {
      await t.session(() => jwt("ana"));
      await t.session(() => null);
    }],
    ["after a token that does not say whose it is", async (t: ReturnType<typeof setup>) => {
      await t.session(() => jwt("ana"));
      await t.session(() => "session:bob");
    }],
  ])("nobody is known %s: it is not sent, and the app is told", async (_, before) => {
    const t = setup();
    await before(t);
    t.network(false);
    await t.session(offline, "one");
    expect((await t.storage.load()).map((r) => r.lastUser)).toEqual([null]);
    t.network(true);
    const had = t.notes();
    const c = t.open(() => jwt("ana"));
    await until(() => t.told.length === 1);
    await tick(20);
    expect([t.told, t.notes()]).toEqual([["one identity_changed unknown"], had]);
    c.close();
  });

  it("a source set in place of one in use may be anyone's: the user before is no guess", async () => {
    const t = setup();
    t.network(false);
    const a = t.open(() => jwt("ana"));
    a.mutation(add, { body: "zero" }).catch(() => {});
    await tick(20);
    a.setAuth(offline);
    a.mutation(add, { body: "one" }).catch(() => {});
    await tick(20);
    a.close();
    expect((await t.storage.load()).map((r) => [r.args.body, r.identity?.subject, r.lastUser])).toEqual([["zero", "ana", undefined], ["one", undefined, null]]);
  });

  it("one that fails says nothing of who is signed in: the last user stays, for as long as it does", async () => {
    const t = setup();
    await t.session(() => jwt("ana"));
    for (let i = 0; i < 2; i++) await t.session(offline);
    expect(await t.storage.getLastUser!()).toEqual({ subject: "ana" });
    const down = t.open(async () => {
      throw new Error("503");
    });
    await tick(30);
    down.close();
    expect(await t.storage.getLastUser!()).toEqual({ subject: "ana" });
  });

  it("it says that nobody is signed in, and the app is closed: called signed out, so it goes as who signs in next", async () => {
    const t = setup();
    await t.session(() => jwt("ana"));
    t.network(false);
    const nobody = gate();
    const c = t.open(async () => (await nobody.opened, null));
    c.mutation(add, { body: "one" }).catch(() => {});
    await tick(5);
    expect((await t.storage.load()).map((r) => r.lastUser)).toEqual([{ subject: "ana" }]);
    c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
    nobody.open();
    await tick(40);
    c.close();
    expect((await t.storage.load()).map((r) => [r.identity, "lastUser" in r])).toEqual([[null, false]]);
    t.told.length = 0;
    t.network(true);
    const next = t.open(() => jwt("bob"));
    await until(() => t.told.length === 1);
    expect([t.told, t.notes()]).toEqual([["one ok"], ["one:bob"]]);
    next.close();
  });

  it("a storage that keeps no last user: it is dropped", async () => {
    const memory = new MemoryPendingStorage();
    const old: PendingStorage = { getClientId: () => memory.getClientId(), setClientId: (id) => memory.setClientId(id), load: () => memory.load(), put: (r) => memory.put(r), remove: (m) => memory.remove(m) };
    const t = setup(old);
    await t.session(() => jwt("ana"), "zero");
    t.network(false);
    await t.session(offline, "one");
    t.network(true);
    const c = t.open(() => jwt("ana"));
    await until(() => t.told.length === 1);
    expect(t.told).toEqual(["one identity_changed unknown"]);
    c.close();
  });
});

it("a record of a client before 0.12, with no mark, goes as who signs in", async () => {
  const t = setup();
  const record: PendingMutationRecord = { mid: "old-1", shard: SHARD, fn: "notes:add", args: { body: "one" }, createdAt: 1, identity: null };
  t.storage.put(record);
  const c = t.open(() => jwt("ana"));
  await until(() => t.told.length === 1);
  expect(t.notes()).toEqual(["one:ana"]);
  c.close();
});

it("the hash of a token: SHA-256 as the platform's, and another one for each token", () => {
  for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) & 255);
    expect(Buffer.from(sha256(data)).toString("hex")).toBe(createHash("sha256").update(data).digest("hex"));
  }
  const tokens = ["session:e", "session:\u00e9", "session:\u0165", "session:e\0", "session:\ud800", ""];
  expect(new Set(tokens.map(hashToken)).size).toBe(tokens.length);
});
