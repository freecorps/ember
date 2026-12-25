// Arguments that JSON does not carry (#691): refused, with their path, before anything is stored or sent.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberClient, MemoryPendingStorage, mutateOverHttp, stableStringify, unsafeRef, type OptimisticUpdate, type QuerySnapshot } from "../src/index.ts";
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
