// The two small things of the client that only `@freecorps/ember-convex-compat` uses: a mutation that its optimistic
// update vetoes, and hearing that a renewed token was accepted.
import { describe, expect, it, vi } from "vitest";
import { unsafeRef, type EmberClientOptions, type MutationOptions } from "../src/index.ts";
import type { FakeServerOptions, FakeSocket } from "../src/testing.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const list = unsafeRef<"query">("messages:mine");
const send = unsafeRef<"mutation">("messages:send");
const jwt = (sub: string, n = 0) => `x.${Buffer.from(JSON.stringify({ sub, n, exp: 4_000_000_000 })).toString("base64url")}.y`;
const subject = (t: string) => (JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sub: string }).sub;

const server = (o: FakeServerOptions = {}) =>
  messagesServer({
    ident: true,
    verify: (t) => ({ subject: subject(t), exp: 4_000_000_000 }),
    queries: { "messages:mine": (db) => db.all("messages").length },
    mutations: { "messages:send": (db) => db.insert("messages", {}) },
    ...o,
  });
const frames = (x: FakeSocket, t: string) => x.sent.filter((m) => m !== "ping" && m.t === t) as any[];

describe("`veto` of a mutation", () => {
  const optimisticUpdate: MutationOptions["optimisticUpdate"] = (store) => store.setQuery(list, {}, 99);

  it("an error drops it after its update ran: nothing is sent, nothing stays on the screen", async () => {
    const s = server();
    const c = makeClient(s);
    c.subscribe(list, {}, {}, () => {});
    await until(() => c.localQueryResult(list, {})?.value === 0);
    const no = new Error("no");
    const order: string[] = [];
    const call = c.mutation(send, {}, { optimisticUpdate: (store, args, m) => (order.push("update"), optimisticUpdate!(store, args, m)), veto: () => (order.push("veto"), no) });
    await expect(call).rejects.toBe(no);
    expect(order).toEqual(["update", "veto"]);
    expect(c.localQueryResult(list, {})?.value).toBe(0);
    expect(c.connectionState().pendingMutations).toBe(0);
    await tick(10);
    expect(frames(s.open(SHARD)[0]!, "mut")).toEqual([]);
    expect(s.rows(SHARD, "messages")).toEqual([]);
    c.close();
  });

  it("nothing: it goes out, and is not asked again", async () => {
    const s = server();
    const c = makeClient(s);
    const veto = vi.fn(() => undefined);
    await c.mutation(send, {}, { optimisticUpdate, veto });
    expect(veto).toHaveBeenCalledTimes(1);
    expect(s.rows(SHARD, "messages")).toHaveLength(1);
    c.close();
  });
});

describe("a renewed token that the server took", () => {
  const lastAccepted = (c: unknown) => (c as { lastAccepted?: string }).lastAccepted;
  async function renewed(options: Partial<EmberClientOptions>, o?: FakeServerOptions) {
    const s = server(o);
    let n = 0;
    const c = makeClient(s, { auth: () => jwt("ana", n), onError: () => {}, ...options });
    c.subscribe(list, {}, {}, () => {});
    await until(() => c.localQueryResult(list, {})?.value === 0);
    n = 1;
    const w = s.open(SHARD)[0]!;
    c.setAuth(() => jwt("ana", n));
    await until(() => frames(w, "auth").some((m) => m.token === jwt("ana", 1)));
    await tick(10);
    return { s, c, w };
  }

  it("is known with `retryRefusedAuth`, by a marker right after the `auth`", async () => {
    const { c, w } = await renewed({ retryRefusedAuth: true });
    expect(lastAccepted(c)).toBe(jwt("ana", 1));
    const after = w.sent.slice(w.sent.findLastIndex((m) => m !== "ping" && m.t === "auth") + 1);
    expect(after).toMatchObject([{ t: "sub", fn: "$auth" }]);
    c.close();
  });

  it("is not one that it refused", async () => {
    const { c } = await renewed({ retryRefusedAuth: true }, { revoked: (t) => t === jwt("ana", 1) });
    expect(lastAccepted(c)).not.toBe(jwt("ana", 1));
    c.close();
  });

  it("costs a client without it no frame", async () => {
    const { c, w } = await renewed({});
    expect(frames(w, "sub").filter((m) => m.fn === "$auth")).toEqual([]);
    c.close();
  });
});
