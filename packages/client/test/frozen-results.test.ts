// Results are read-only in development (#698): a change in place throws where it is made, instead of showing up later
// as a wrong list. Production builds freeze nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { anyApi, type ClientPlugin, type EmberClient, type EmberError, type FunctionReference, type OptimisticLocalStore, type QuerySnapshot } from "../src/index.ts";
import { makeClient, messagesServer, SHARD, until } from "./helpers.ts";

type Row = { _id: string; channel: string; body: string; key: Uint8Array; tags: Array<{ name: string }> };
type Boxed = { title: string; count: number; rows: Row[] };
const api = anyApi as unknown as {
  messages: {
    docs: FunctionReference<"query", "public", { channel: string }, Row[]>;
    boxed: FunctionReference<"query", "public", { channel: string }, Boxed>;
    send: FunctionReference<"mutation", "public", { channel: string; body: string }, string>;
  };
};
const args = { channel: "c" };
const READ_ONLY = /read only property|not extensible/;

const server = () => {
  const s = messagesServer({
    queries: {
      "messages:docs": (db, { channel }) => db.where("messages", "channel", channel),
      "messages:boxed": (db, { channel }) => {
        const rows = db.where("messages", "channel", channel);
        return { title: "box", count: rows.length, rows };
      },
    },
    mutations: {
      "messages:seed": (db, { channel, n }) => {
        for (let i = 0; i < n; i++) db.insert("messages", { channel, body: `message ${i} with some text`, key: new Uint8Array([i, 1]), tags: [{ name: `t${i}` }] });
      },
      "messages:tag": (db, { id, name }) => db.patch("messages", id, { tags: [{ name }], key: new Uint8Array([9, 9]) }),
    },
  });
  s.mutateDirect(SHARD, "messages:seed", { channel: "c", n: 20 });
  return s;
};

const clients: EmberClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function shown<T>(client: EmberClient, ref: FunctionReference<"query", "public", { channel: string }, T>) {
  clients.push(client);
  let last: QuerySnapshot<T> | undefined;
  client.subscribe(ref, args, {}, (s) => (last = s));
  await until(() => last?.status === "success");
  return () => last!.value as T;
}
const ids = (rows: Row[]) => rows.map((r) => r._id);
/** Every array and plain object of `x` is frozen, and nothing else is. */
function check(x: unknown): void {
  if (typeof x !== "object" || x === null) return;
  if (x instanceof Uint8Array) return expect(Object.isFrozen(x)).toBe(false);
  expect(Object.isFrozen(x)).toBe(true);
  Object.values(x).forEach(check);
}

describe("a change in place throws, and the next result is right", () => {
  it("a list sorted or reversed in place", async () => {
    const s = server();
    const value = await shown(makeClient(s), api.messages.docs);
    const order = ids(value());
    expect(() => value().reverse()).toThrow(READ_ONLY);
    expect(() => value().sort(() => -1)).toThrow(READ_ONLY);
    expect(ids([...value()].reverse())).toEqual([...order].reverse());
    s.mutateDirect(SHARD, "messages:send", { channel: "c", body: "new" });
    await until(() => value().length === 21);
    expect(ids(value()).slice(0, 20)).toEqual(order);
  });

  it("a field of a row, and one deeper", async () => {
    const value = await shown(makeClient(server()), api.messages.docs);
    expect(() => (value()[0]!.body = "mine")).toThrow(READ_ONLY);
    expect(() => (value()[0]!.tags[0]!.name = "mine")).toThrow(READ_ONLY);
    expect(value()[0]!.body).toBe("message 0 with some text");
  });

  it("a push in `updateQuery`: the update is undone and reported, the mutation goes on; a new list is right", async () => {
    const errors: EmberError[] = [];
    const client = makeClient(server(), { onError: (e) => errors.push(e) });
    const value = await shown(client, api.messages.docs);
    const mine = { _id: "tmp", channel: "c", body: "mine", key: new Uint8Array(1), tags: [] };
    const send = (update: (xs: Row[]) => Row[]) =>
      client.mutation(api.messages.send, { channel: "c", body: "mine" }, { optimisticUpdate: (store) => store.updateQuery(api.messages.docs, args, update) });
    const wrong = send((xs) => (xs.push(mine), xs));
    expect(value()).toHaveLength(20);
    expect(errors).toMatchObject([{ code: "optimistic_update_failed", message: expect.stringMatching(READ_ONLY) }]);
    await wrong;
    await until(() => value().length === 21);
    const right = send((xs) => [...xs, mine]);
    expect(value()).toHaveLength(22);
    await right;
    expect(value()).toHaveLength(22);
    expect(errors).toHaveLength(1);
  });
});

describe("the client's own work on a frozen value", () => {
  it.each(["diff", "vdiff"] as const)("%s: new rows are frozen, the others are the same objects, bytes and lists inside are right", async (kind) => {
    const s = server();
    const client = makeClient(s);
    const boxed = kind === "vdiff";
    const read = await (boxed ? shown(client, api.messages.boxed) : shown(client, api.messages.docs));
    const rows = () => (boxed ? (read() as Boxed).rows : (read() as Row[]));
    const before = rows();
    check(read());
    s.mutateDirect(SHARD, "messages:tag", { id: before[3]!._id, name: "changed" });
    await until(() => rows()[3]!.tags[0]!.name === "changed");
    expect(rows()[3]!.key).toEqual(new Uint8Array([9, 9]));
    expect(rows()[4]).toBe(before[4]);
    expect(before[3]!.tags).toEqual([{ name: "t3" }]);
    s.mutateDirect(SHARD, "messages:send", { channel: "c", body: "new" });
    await until(() => rows().length === 21);
    check(read());
    const changes = s.open()[0]!.received.flatMap((f) => (f !== "pong" && f.t === "patch" ? f.changes : []));
    expect(changes).toHaveLength(2);
    expect(changes.every((c) => kind in c)).toBe(true);
  });
});

it("a hydrated state: untouched until a subscription shows it, then read-only; a second client hydrates from the same object", async () => {
  const s = server();
  const reader = makeClient(s);
  clients.push(reader);
  // What a server render keeps and hands to more than one client.
  const state = [await reader.fetchForHydration(api.messages.docs, args)];
  const rows = state[0]!.value as Row[];
  for (const n of [21, 22]) {
    const client = makeClient(s);
    await client.hydrate(...state);
    expect(client.watchQuery(api.messages.docs, args).getSnapshot().value).toBe(rows);
    expect(Object.isFrozen(rows)).toBe(n === 22);
    const value = await shown(client, api.messages.docs);
    if (n === 21) expect(value()).toBe(rows);
    check(rows);
    expect(() => rows.reverse()).toThrow(READ_ONLY);
    s.mutateDirect(SHARD, "messages:send", { channel: "c", body: `new ${n}` });
    await until(() => value().length === n);
    check(value());
    expect(value().slice(0, 20)).toEqual(rows);
    expect(value().at(-1)!.body).toBe(`new ${n}`);
  }
  expect(rows).toHaveLength(20);
  // The entry itself is the app's.
  expect(Object.isFrozen(state[0])).toBe(false);
});

it("what is frozen already is not walked again", async () => {
  const s = server();
  const value = await shown(makeClient(s), api.messages.docs);
  const freeze = vi.spyOn(Object, "freeze");
  try {
    s.mutateDirect(SHARD, "messages:send", { channel: "c", body: "new" });
    await until(() => value().length === 21);
    const mine = new Set<unknown>([value(), ...value().flatMap((r) => [r, r.tags, ...(r.tags ?? [])])]);
    // The new list and the new row, not the 20 rows from before.
    expect(freeze.mock.calls.filter(([x]) => mine.has(x)).map(([x]) => x)).toEqual([value()[20], value()]);
  } finally {
    freeze.mockRestore();
  }
});

describe("what is not the client's is left alone", () => {
  it("bytes: still writable", async () => {
    const value = await shown(makeClient(server()), api.messages.docs);
    const key = value()[2]!.key;
    key[0] = 7;
    expect([...key]).toEqual([7, 1]);
  });

  it("what a plugin returns, and what it holds", async () => {
    class Doc {
      note = { text: "a" };
    }
    const doc = new Doc();
    const made = { rows: [{ doc }] };
    const plugin: ClientPlugin = { name: "p", result: () => made };
    const client = makeClient(server(), { plugins: [plugin] });
    const value = await shown(client, api.messages.docs);
    expect(value()).toBe(made);
    // Read again, from what the client remembers of the plugin's answer.
    let read: unknown;
    await client.mutation(api.messages.send, { channel: "other", body: "x" }, { optimisticUpdate: (store) => void (read = store.getQuery(api.messages.docs, args)) });
    expect(read).toBe(made);
    doc.note.text = "b";
    made.rows.push({ doc });
    expect(made.rows).toHaveLength(2);
  });

  it("an object the app gave to `setQuery`", async () => {
    const client = makeClient(server());
    const value = await shown(client, api.messages.docs);
    const list: Row[] = [{ _id: "tmp", channel: "c", body: "mine", key: new Uint8Array(1), tags: [] }];
    const sent = client.mutation(api.messages.send, { channel: "c", body: "mine" }, { optimisticUpdate: (store: OptimisticLocalStore) => store.setQuery(api.messages.docs, args, list) });
    expect(value()).toBe(list);
    list[0]!.body = "still mine";
    list.push(list[0]!);
    expect(list).toHaveLength(2);
    await sent;
  });
});

it("a production build freezes nothing", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.resetModules();
  const { makeClient: production } = await import("./helpers.ts");
  const value = await shown(production(server()), api.messages.docs);
  expect(Object.isFrozen(value())).toBe(false);
  expect(Object.isFrozen(value()[0])).toBe(false);
  // Nor the list a paginated query is shown as.
  const { readOnlyList } = await import("../src/frozen.ts");
  const list = [1, 2];
  readOnlyList(list);
  expect(list.reverse()).toEqual([2, 1]);
});

it("without a `process` (a page nothing was built for) nothing is frozen and nothing throws", async () => {
  vi.resetModules();
  const real = globalThis.process;
  vi.stubGlobal("process", undefined);
  const { readOnly } = await import("../src/frozen.ts").finally(() => vi.stubGlobal("process", real));
  const x = { a: [1] };
  readOnly(x);
  expect(Object.isFrozen(x)).toBe(false);
});
