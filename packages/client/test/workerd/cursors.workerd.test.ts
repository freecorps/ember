// A live list whose cursors the server refuses (#682), over real sockets, shards and engine: it starts over, and shows no error.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EmberClient, unsafeRef, watchPaginatedQuery, type PaginatedSnapshot } from "../../src/index.ts";
import { SelfWebSocket } from "./socket.ts";
import { lists } from "./worker.ts";

let shard: string;
let client: EmberClient;
beforeEach(() => {
  shard = `org:cursors-${crypto.randomUUID()}`;
  client = new EmberClient({ url: "http://ember", WebSocket: SelfWebSocket, fetch: ((i: RequestInfo | URL, o?: RequestInit) => SELF.fetch(i as any, o as any)) as typeof fetch, connectivity: null, defaultShard: shard, heartbeat: false });
});
afterEach(() => {
  client.close();
  Object.assign(lists, { by: "by_a", order: "asc" });
});

function open<T>(fn: string) {
  const h = watchPaginatedQuery<T>(client, unsafeRef(fn), {}, { initialNumItems: 3 });
  const seen: PaginatedSnapshot<T>[] = [];
  h.subscribe(() => seen.push(h.getSnapshot()));
  const load = async (n: number) => {
    for (;;) {
      await expect.poll(() => h.getSnapshot().status).toBe("CanLoadMore");
      if (h.getSnapshot().results.length >= n) return;
      h.loadMore(3);
    }
  };
  return { h, seen, load };
}

it.each([
  ["another index", { by: "by_b" }, [9, 8, 7]],
  ["another direction", { order: "desc" }, [9, 8, 7]],
] as const)("a deploy that reads by %s", async (_, change, first) => {
  // (`a` goes up, `b` goes down.)
  for (let i = 0; i < 10; i++) await client.mutation(unsafeRef("wide:add"), { a: String(i), b: -i, c: "" });
  const { h, seen, load } = open<{ a: string }>("lists:page");
  const rows = () => h.getSnapshot().results.map((r) => Number(r.a));
  await load(6);
  expect(rows()).toEqual([0, 1, 2, 3, 4, 5]);
  Object.assign(lists, change);
  // (A deploy ends the shard's object, and with it its sockets.)
  await runInDurableObject((env as unknown as { SHARD: DurableObjectNamespace }).SHARD.getByName(shard), (_i, state) => state.abort("test: deployed")).catch(() => {});
  await expect.poll(rows).toEqual(first);
  await load(9);
  expect(rows()).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
  expect(seen.filter((s) => s.error)).toEqual([]);
});

it("the data moves the query to another range of its index: the rows of that range, from the first", async () => {
  const add = (room: string, body: string) => client.mutation(unsafeRef("shared:put"), { room, body });
  for (const room of ["b", "a"]) for (let i = 0; i < 8; i++) await add(room, `${room}${i}`);
  await add("config", "a");
  const { h, seen, load } = open<{ body: string }>("lists:room");
  const rows = () => h.getSnapshot().results.map((r) => r.body);
  await load(6);
  await add("config", "b");
  await expect.poll(rows).toEqual(["b0", "b1", "b2"]);
  await load(6);
  expect(rows()).toEqual(["b0", "b1", "b2", "b3", "b4", "b5"]);
  expect(seen.filter((s) => s.error)).toEqual([]);
});
