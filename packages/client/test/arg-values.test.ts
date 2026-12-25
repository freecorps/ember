// Arguments that JSON does not carry (#691): refused, with their path, before anything is stored or sent.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberClient, MemoryPendingStorage, mutateOverHttp, stableStringify, unsafeRef, type ClientPlugin, type OptimisticUpdate, type QuerySnapshot } from "../src/index.ts";
import { watchPaginatedQuery } from "../src/paginate.ts";
import { makeClient, messagesServer, tick, until } from "./helpers.ts";

const list = unsafeRef<"query">("messages:list");
const send = unsafeRef<"mutation">("messages:send");
const act = unsafeRef<"action">("messages:act");

const clients: EmberClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
});

const BAD: Array<[string, unknown, string]> = [
  ["Date", new Date(0), "its getTime() or toISOString()"],
  ["Map", new Map([["a", 1]]), "Object.fromEntries(map) or [...map]"],
  ["Set", new Set([1]), "[...set]"],
  ["ArrayBuffer", new ArrayBuffer(2), "new Uint8Array(buffer)"],
  ["File", new File(["a"], "a.txt"), "its id, once uploaded"],
];

function setup(update?: OptimisticUpdate) {
  const server = messagesServer();
  const storage = new MemoryPendingStorage();
  const put = vi.spyOn(storage, "put");
  const c = makeClient(server, { storage, ...(update ? { optimisticUpdates: { "messages:send": update } } : {}) });
  clients.push(c);
  return { server, put, c };
}

describe.each(BAD)("a %s", (name, value, give) => {
  it.each([
    ["in an object", { filter: { at: value } }, "args.filter.at"],
    ["in an array", { list: [1, value] }, "args.list[1]"],
  ])("%s: every kind of call refuses it with its path; nothing is stored or sent", async (_, args, path) => {
    const ran = vi.fn();
    const { server, put, c } = setup(ran);
    const refused = (fn: string) => ({ code: "bad_args", outcome: "rejected", message: `Invalid arguments for ${fn}: Cannot convert ${name} to JSON (at ${path}): give ${give}` });

    await expect(c.mutation(send, args)).rejects.toMatchObject(refused("messages:send"));
    await expect(mutateOverHttp(c, send, args)).rejects.toMatchObject(refused("messages:send"));
    await expect(c.action(act, args)).rejects.toMatchObject(refused("messages:act"));
    await expect(c.query(list, args)).rejects.toMatchObject(refused("messages:list"));
    await expect(c.fetchForHydration(list, args)).rejects.toMatchObject(refused("messages:list"));
    const seen: QuerySnapshot[] = [];
    c.subscribe(list, args, undefined, (s) => seen.push(s));
    expect(seen).toMatchObject([{ status: "error", error: refused("messages:list") }]);
    expect(watchPaginatedQuery(c, list, args, { initialNumItems: 2 }).getSnapshot().error).toMatchObject(refused("messages:list"));

    await tick(5);
    expect(ran).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(c.connectionState().pendingMutations).toBe(0);
    expect(server.httpRequests).toEqual([]);
    expect(server.history).toEqual([]);
  });

  it("in the key of a query: refused, as two different values would have the same", () => {
    expect(() => stableStringify({ at: value })).toThrow(`Cannot convert ${name} to JSON (at at): give ${give}`);
  });

  it("in the arguments an optimistic update gives `setQuery`: reported, and the mutation goes on", async () => {
    const onError = vi.fn();
    const server = messagesServer();
    const c = makeClient(server, { onError });
    clients.push(c);
    await c.mutation(send, { channel: "a", body: "hi" }, { optimisticUpdate: (store) => store.setQuery(list, { channel: value }, []) });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "optimistic_update_failed", message: `Cannot convert ${name} to JSON (at channel): give ${give}` }), expect.anything());
    await until(() => server.rows("org:acme", "messages").length === 1);
  });
});

it("bytes, int64, special numbers and an object of an app's class go as before", async () => {
  class Point {
    x = 1;
  }
  const { server, c } = setup();
  await c.mutation(send, { channel: "a", body: { b: new Uint8Array([1]), n: 5n, z: -0, p: new Point(), u: undefined } });
  expect(server.rows("org:acme", "messages")).toMatchObject([{ body: { b: new Uint8Array([1]), n: 5n, z: -0, p: { x: 1 } } }]);
});

it("a restored mutation that holds a `Date` (an earlier version sent `{}` for it) is dropped, and the ones after it go in order", async () => {
  const storage = new MemoryPendingStorage();
  const order: string[] = [];
  const remove = storage.remove.bind(storage);
  storage.remove = (mid) => (order.push(`removed ${mid}`), remove(mid));
  const onError = vi.fn();
  const record = (mid: string, body: unknown) => ({ mid, shard: "org:acme", fn: "messages:send", args: { channel: "a", body }, createdAt: 1, identity: null });
  for (const r of [record("s-1", "first"), record("s-2", { at: new Date(7) }), record("s-3", "third")]) storage.put(r as never);
  const server = messagesServer();
  const results: unknown[] = [];
  const c = makeClient(server, {
    storage,
    onError,
    onRestoredMutationResult: (r, out) => {
      order.push(`told ${r.mid}`);
      results.push([r.mid, out.ok ? "ran" : { code: out.error.code, outcome: out.error.outcome, message: out.error.message }]);
      if (r.mid === "s-2") throw new Error("the app's own");
    },
  });
  clients.push(c);
  await c.mutation(send, { channel: "a", body: "new" });
  await until(() => results.length === 3);
  expect(server.rows("org:acme", "messages").map((r) => (r as { body: unknown }).body)).toEqual(["first", "third", "new"]);
  expect(results).toContainEqual(["s-2", { code: "bad_args", outcome: "unknown", message: "Invalid arguments for messages:send: Cannot convert Date to JSON (at args.body.at): give its getTime() or toISOString(); it was not sent again, and may have run before" }]);
  expect(results).toEqual(expect.arrayContaining([["s-1", "ran"], ["s-3", "ran"]]));
  await until(() => c.connectionState().pendingMutations === 0);
  expect(await storage.load()).toEqual([]);
  // Told first: whatever becomes of the removal, or of the app's callback.
  expect(order.filter((x) => x.endsWith("s-2"))).toEqual(["told s-2", "removed s-2"]);
  expect(onError.mock.calls.map(([e]) => [e.code, e.message])).toEqual([["listener_failed", "onRestoredMutationResult: the app's own"]]);
});

describe("with a plugin, what is checked is what it gives", () => {
  const text = (a: Record<string, unknown>) => (a.body instanceof Date ? { ...a, body: a.body.toISOString() } : a);
  const args = { channel: "a", body: new Date(7) };
  const make = (plugin: ClientPlugin) => {
    const server = messagesServer();
    const storage = new MemoryPendingStorage();
    const put = vi.spyOn(storage, "put");
    const c = makeClient(server, { storage, plugins: [plugin] });
    clients.push(c);
    return { server, put, c };
  };

  it("one that writes a `Date` as text still may", async () => {
    const { server, c } = make({ name: "dates", queryArgs: text, actionArgs: text, mutationArgs: (a) => ({ wireArgs: text(a) }) });
    await c.mutation(send, args);
    expect(server.rows("org:acme", "messages")).toMatchObject([{ body: "1970-01-01T00:00:00.007Z" }]);
    await expect(c.query(list, { channel: "a", body: new Date(7) })).resolves.toHaveLength(1);
  });

  it("one that leaves a `Date` is refused: nothing is stored or sent, and the optimistic update is undone", async () => {
    const at = { ...args };
    for (const wireArgs of [at, Promise.resolve(at)]) {
      const { server, put, c } = make({ name: "none", queryArgs: (a) => ({ ...a }), actionArgs: (a) => ({ ...a }), mutationArgs: () => ({ wireArgs }) });
      const refused = (fn: string) => ({ code: "bad_args", outcome: "rejected", message: `Invalid arguments for ${fn}: Cannot convert Date to JSON (at args.body): give its getTime() or toISOString()` });
      const ran = vi.fn();
      await expect(c.mutation(send, args, { optimisticUpdate: ran })).rejects.toMatchObject(refused("messages:send"));
      expect(ran).toHaveBeenCalled();
      await expect(c.action(act, args)).rejects.toMatchObject(refused("messages:act"));
      await expect(c.query(list, args)).rejects.toMatchObject(refused("messages:list"));
      const seen: QuerySnapshot[] = [];
      c.subscribe(list, args, undefined, (s) => seen.push(s));
      expect(seen).toMatchObject([{ status: "error", error: refused("messages:list") }]);
      await tick(5);
      expect(put).not.toHaveBeenCalled();
      expect(c.connectionState().pendingMutations).toBe(0);
      expect(server.history.flatMap((ws) => ws.sent).filter((m) => (m as { t?: string }).t === "mut")).toEqual([]);
    }
  });
});
