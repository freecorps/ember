// `EmberClientOptions.plugins` (plugins.ts): the generic hook the E2EE plugin uses. A toy "codec" plugin (rot13 of
// `body`) shows every path: subscription values (snap, rowdiff patch, paginate), one-shot query/mutation/action
// results, mutation args (wire vs optimistic, async, call order, nothing plaintext stored), restored mutations,
// session events and `refresh()`.
import { describe, expect, it } from "vitest";
import { anyApi, composePlugins, MemoryPendingStorage, watchPaginatedQuery, type ClientPlugin, type ClientPluginHost, type ClientSessionEvent, type FunctionReference, type PendingMutationRecord, type QuerySnapshot } from "../src/index.ts";
import { FakeFunctionError } from "../src/testing.ts";
import { gate, makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

type Msg = { _id: string; channel: string; body: string };
const api = anyApi as unknown as {
  messages: {
    docs: FunctionReference<"query", "public", { channel: string }, Msg[]>;
    page: FunctionReference<"query", "public", { channel: string; paginationOpts: { numItems: number; cursor: string | null } }, { page: Msg[]; isDone: boolean; continueCursor: string }>;
    post: FunctionReference<"mutation", "public", { channel: string; body: string }, Msg>;
    edit: FunctionReference<"mutation", "public", { id: string; body: string }, null>;
  };
};

const rot = (s: string) => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));
/** Deep map of `body` fields. */
const mapBodies = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(mapBodies) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "body" && typeof x === "string" ? rot(x) : mapBodies(x)])) : v;

function server() {
  return messagesServer({
    queries: {
      "messages:docs": (db, { channel }) => db.where("messages", "channel", channel),
      "messages:page": (db, { channel, paginationOpts }) => {
        const rows = db.where<Msg>("messages", "channel", channel);
        const from = paginationOpts.cursor === null ? 0 : Number(paginationOpts.cursor);
        const page = rows.slice(from, from + paginationOpts.numItems);
        return { page, isDone: from + page.length >= rows.length, continueCursor: String(from + page.length) };
      },
    },
    mutations: {
      "messages:post": (db, { channel, body }) => {
        const id = db.insert("messages", { channel, body });
        return db.all<Msg>("messages").find((m) => m._id === id);
      },
      "messages:edit": (db, { id, body }) => db.patch("messages", id, { body }),
    },
  });
}

function codec(o: { async?: boolean; events?: ClientSessionEvent[]; delays?: number[] } = {}) {
  let host: ClientPluginHost | undefined;
  let gen = 0;
  const calls = { result: 0, mutationArgs: 0 };
  const later = <T>(v: T, ms = 0): T | Promise<T> => (o.async ? new Promise((r) => setTimeout(() => r(v), ms)) : v);
  const plugin: ClientPlugin = {
    name: "rot13",
    attach: (h) => (host = h),
    mutationArgs: (args) => {
      calls.mutationArgs++;
      const ms = o.delays?.shift() ?? 0;
      return later({ wireArgs: mapBodies(args) as Record<string, unknown> }, ms);
    },
    restoredArgs: (wire) => (wire.body === "skip" ? undefined : (mapBodies(wire) as Record<string, unknown>)),
    result: (value) => {
      calls.result++;
      if (gen < 0) throw new Error("locked");
      return later(mapBodies(value));
    },
    session: (e) => o.events?.push(e),
  };
  return { plugin, calls, lock: () => ((gen = -1), host!.refresh(true)), unlock: () => ((gen = 0), host!.refresh()) };
}

function collect<T>() {
  const seen: QuerySnapshot<T>[] = [];
  return { seen, cb: (s: QuerySnapshot<T>) => seen.push(s), last: () => seen[seen.length - 1] };
}

describe.each([false, true])("plugins (async: %s)", (async) => {
  it("decodes snapshots, rowdiff patches and one-shot results; the wire and storage hold the encoded args", async () => {
    const s = server();
    const storage = new MemoryPendingStorage();
    const stored: PendingMutationRecord[] = [];
    const put = storage.put.bind(storage);
    storage.put = (r) => (stored.push(structuredClone(r)), put(r));
    const c = codec({ async });
    const client = makeClient(s, { plugins: [c.plugin], storage });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    const posted = await client.mutation(api.messages.post, { channel: "c", body: "hello" });
    // The server stored the wire form; the app sees plaintext (result and subscription).
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["uryyb"]);
    expect(posted.body).toBe("hello");
    expect(stored.map((r) => r.args.body)).toEqual(["uryyb"]);
    await until(() => a.last()?.value?.length === 1);
    expect(a.last()!.value![0]!.body).toBe("hello");
    // A rowdiff patch (many rows, one edited) is decoded whole.
    for (let i = 0; i < 30; i++) s.mutateDirect(SHARD, "messages:post", { channel: "c", body: rot(`row ${i}`) });
    await until(() => a.last()?.value?.length === 31);
    const sock = s.open(SHARD)[0]!;
    const before = sock.received.length;
    s.mutateDirect(SHARD, "messages:edit", { id: posted._id, body: rot("edited") });
    await until(() => a.last()?.value?.[0]?.body === "edited");
    // It came as a per-row diff (not a full value) and was decoded whole.
    const patches = sock.received.slice(before).filter((m) => m !== "pong" && m.t === "patch") as Array<{ changes: Array<{ diff?: unknown; value?: unknown }> }>;
    expect(patches.flatMap((p) => p.changes).some((ch) => ch.diff !== undefined && ch.value === undefined)).toBe(true);
    expect(a.last()!.value!.slice(1).every((m, i) => m.body === `row ${i}`)).toBe(true);
    expect(await client.query(api.messages.docs, { channel: "c" })).toHaveLength(31);
    expect((await client.query(api.messages.docs, { channel: "c" }))[0]!.body).toBe("edited");
    client.close();
  });

  it("runs optimistic updates on the plaintext args, keeps call order, and drops a failed transform", async () => {
    const s = server();
    // The first call's transform is the slowest: the second still goes out after it.
    const c = codec({ async, delays: [30, 0, 0] });
    const client = makeClient(s, { plugins: [c.plugin] });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    const seenArgs: unknown[] = [];
    const update = (store: Parameters<NonNullable<Parameters<typeof client.mutation>[2]>["optimisticUpdate"] & {}>[0], args: { channel: string; body: string }) => {
      seenArgs.push(args.body);
      store.updateQuery(api.messages.docs, { channel: "c" }, (cur) => [...cur, { _id: `tmp-${args.body}`, channel: "c", body: args.body }]);
    };
    const one = client.mutation(api.messages.post, { channel: "c", body: "first" }, { optimisticUpdate: update });
    const two = client.mutation(api.messages.post, { channel: "c", body: "second" }, { optimisticUpdate: update });
    // Optimistic at once, in plaintext (and the base it reads is the decoded value).
    expect(a.last()!.optimistic).toBe(true);
    expect(a.last()!.value!.map((m) => m.body)).toEqual(["first", "second"]);
    await Promise.all([one, two]);
    expect(seenArgs.every((b) => b === "first" || b === "second")).toBe(true);
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["svefg", "frpbaq"]);
    await until(() => !a.last()!.optimistic && a.last()!.value!.length === 2);
    expect(a.last()!.value!.map((m) => m.body)).toEqual(["first", "second"]);

    const failing = makeClient(s, {
      plugins: [
        {
          name: "no",
          mutationArgs: () => {
            // Sync: a throw; async: a rejected promise.
            if (!async) throw new Error("refused");
            return Promise.reject(new Error("refused"));
          },
        },
      ],
    });
    await expect(failing.mutation(api.messages.post, { channel: "c", body: "x" })).rejects.toThrow("refused");
    expect(failing.connectionState().pendingMutations).toBe(0);
    expect(s.rows(SHARD, "messages")).toHaveLength(2);
    failing.close();
    client.close();
  });

  it("paginate() pages go through result; refresh() re-runs it and a failure is the error", async () => {
    const s = server();
    for (let i = 0; i < 5; i++) s.mutateDirect(SHARD, "messages:post", { channel: "c", body: rot(`m${i}`) });
    const c = codec({ async });
    const client = makeClient(s, { plugins: [c.plugin] });
    const h = watchPaginatedQuery<Msg>(client, api.messages.page, { channel: "c" }, { initialNumItems: 2 });
    const off = h.subscribe(() => {});
    await until(() => h.getSnapshot().results.length === 2);
    h.loadMore(2);
    await until(() => h.getSnapshot().results.length === 4);
    expect(h.getSnapshot().results.map((m) => m.body)).toEqual(["m0", "m1", "m2", "m3"]);
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    c.lock();
    // Synchronously: nothing decoded is shown any more.
    expect(a.last()!.status).toBe("error");
    expect(h.getSnapshot().results).toEqual([]);
    c.unlock();
    await until(() => a.last()?.status === "success" && h.getSnapshot().results.length === 4);
    off();
    client.close();
  });
});

describe("plugins: lifecycle", () => {
  it("tells plugins of sign-out, an expiry for nobody, an account switch and close", async () => {
    const b64 = (x: object) => btoa(JSON.stringify(x)).replace(/=+$/, "");
    const jwt = (sub: string) => `${b64({ alg: "none" })}.${b64({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
    const s = messagesServer({ queries: { "messages:docs": (db, { channel }) => db.where("messages", "channel", channel) }, verify: (t) => ({ subject: JSON.parse(atob(t.split(".")[1]!)).sub }) });
    const events: ClientSessionEvent[] = [];
    const c = codec({ events });
    let token: string | null = jwt("alice");
    const client = makeClient(s, { plugins: [c.plugin], auth: () => token });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    // The token expires and the refresh answers for nobody.
    token = null;
    s.expireAuth(SHARD);
    await until(() => events.includes("authExpired"));
    token = jwt("bob");
    client.setAuth(() => token);
    expect(events).toContain("identityChanged");
    client.setAuth(undefined);
    expect(events).toContain("signOut");
    client.close();
    expect(events[events.length - 1]).toBe("close");
  });

  it("restored mutations run their optimistic update with restoredArgs (or none)", async () => {
    const s = server();
    const storage = new MemoryPendingStorage();
    const base = { shard: SHARD, fn: "messages:post", createdAt: Date.now(), identity: null };
    await storage.put({ ...base, mid: "old-1", args: { channel: "c", body: rot("restored") } });
    await storage.put({ ...base, mid: "old-2", args: { channel: "c", body: "skip" } });
    const c = codec();
    const seen: string[] = [];
    const client = makeClient(s, {
      plugins: [c.plugin],
      storage,
      WebSocket: class {
        // Never connects: the restored mutations stay pending.
        readyState = 0;
        send() {}
        close() {}
        onopen = null;
        onmessage = null;
        onclose = null;
        onerror = null;
      } as never,
      optimisticUpdates: { "messages:post": (_store, args) => seen.push(String(args.body)) },
    });
    await client.ready();
    await tick();
    expect(seen).toEqual(["restored"]);
    client.close();
  });

  it("several plugins compose (composePlugins): args in order, results in reverse order; two in `plugins` throw", async () => {
    const s = server();
    const tag = (t: string): ClientPlugin => ({
      name: t,
      mutationArgs: (a) => ({ wireArgs: { ...a, body: `${a.body}>${t}` } }),
      result: (v) => (v && typeof v === "object" && "body" in v ? { ...v, body: `${(v as Msg).body}<${t}` } : v),
    });
    const client = makeClient(s, { plugins: [composePlugins(tag("a"), tag("b"))] });
    const r = await client.mutation(api.messages.post, { channel: "c", body: "x" });
    expect(s.rows(SHARD, "messages")[0]!.body).toBe("x>a>b");
    expect(r.body).toBe("x>a>b<b<a");
    client.close();
    // Never one of them silently dropped.
    expect(() => makeClient(s, { plugins: [tag("a"), tag("b")] })).toThrow(/composePlugins/);
  });

  it("composePlugins keeps the first plugin's optimisticArgs synchronous when its wire args are a promise (CodeRabbit)", async () => {
    const s = server();
    // The E2EE plugin's shape: an id generated now (optimistic args), the wire args sealed later.
    const first: ClientPlugin = { name: "seal", mutationArgs: (a) => ({ wireArgs: new Promise((r) => setTimeout(() => r({ ...a, body: rot(a.body as string) }), 20)), optimisticArgs: { ...a, body: `${a.body}!` } }) };
    // Its answer a promise (the case that hid the first one's optimistic args).
    const second: ClientPlugin = { name: "tag", mutationArgs: (a) => Promise.resolve({ wireArgs: { ...a, body: `${a.body}#` } }) };
    const client = makeClient(s, { plugins: [composePlugins(first, second)] });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    const seen: string[] = [];
    const done = client.mutation(api.messages.post, { channel: "c", body: "hi" }, { optimisticUpdate: (store, args) => void seen.push((args as { body: string }).body) });
    // At once, with the first plugin's optimistic args.
    expect(seen).toEqual(["hi!"]);
    await done;
    expect(s.rows(SHARD, "messages")[0]).toMatchObject({ body: "uv#" });
    client.close();
  });

  it("a later mutation's rejected wire args are handled at once, and async optimistic args re-run the update (CodeRabbit)", async () => {
    const s = server();
    let n = 0;
    const first = gate();
    const plugin: ClientPlugin = {
      name: "slow",
      mutationArgs: (a) =>
        ++n === 1
          ? { wireArgs: first.opened.then(() => a) }
          : n === 2
            ? { wireArgs: Promise.reject(new Error("refused")) }
            : Promise.resolve({ wireArgs: a, optimisticArgs: { ...a, body: "late" } }),
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const client = makeClient(s, { plugins: [plugin] });
      const a = collect<Msg[]>();
      client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
      await until(() => a.last()?.status === "success");
      const one = client.mutation(api.messages.post, { channel: "c", body: "one" });
      const two = client.mutation(api.messages.post, { channel: "c", body: "two" });
      await tick(10);
      expect(unhandled).toEqual([]);
      const refused = expect(two).rejects.toThrow("refused");
      first.open();
      await one;
      await refused;
      // The update first runs with the app's args, then again with the plugin's (async) optimistic args.
      // Kept pending (the server does not see it yet): the overlay is what shows.
      s.open(SHARD)[0]!.holdIncoming();
      const update = (store: Parameters<NonNullable<Parameters<typeof client.mutation>[2]>["optimisticUpdate"] & {}>[0], args: { body: string }) =>
        store.updateQuery(api.messages.docs, { channel: "c" }, (cur) => [...cur, { _id: "tmp", channel: "c", body: args.body }]);
      client.mutation(api.messages.post, { channel: "c", body: "early" }, { optimisticUpdate: update }).catch(() => {});
      expect(a.last()!.value!.at(-1)!.body).toBe("early");
      await until(() => a.last()!.value!.some((m) => m.body === "late"));
      client.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("optimistic updates find a query by its args after queryArgs; fetchForHydration sends and keys them the same (CodeRabbit)", async () => {
    const s = server();
    const upper: ClientPlugin = { name: "upper", queryArgs: (a) => ("channel" in a ? { ...a, channel: String(a.channel).toUpperCase() } : a) };
    s.mutateDirect(SHARD, "messages:post", { channel: "C", body: "stored" });
    const client = makeClient(s, { plugins: [upper] });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.value?.length === 1);
    s.open(SHARD)[0]!.holdIncoming();
    client.mutation(api.messages.post, { channel: "C", body: "new" }, { optimisticUpdate: (store) => store.updateQuery(api.messages.docs, { channel: "c" }, (cur) => [...cur, { _id: "tmp", channel: "C", body: "optimistic" }]) }).catch(() => {});
    expect(a.last()!.value!.map((m) => m.body)).toContain("optimistic");
    const h = await client.fetchForHydration(api.messages.docs, { channel: "c" });
    expect(h.args).toEqual({ channel: "C" });
    expect((h.value as Msg[])[0]!.body).toBe("stored");
    client.close();
  });

  it("getAllQueries hands out the app's args, so setQuery with them reaches the subscription (a non-idempotent queryArgs) (CodeRabbit)", async () => {
    const s = server();
    const bang: ClientPlugin = { name: "bang", queryArgs: (a) => ("channel" in a ? { ...a, channel: `${String(a.channel)}!` } : a) };
    s.mutateDirect(SHARD, "messages:post", { channel: "c!", body: "stored" });
    const client = makeClient(s, { plugins: [bang] });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.value?.length === 1);
    s.open(SHARD)[0]!.holdIncoming();
    const listed: unknown[] = [];
    client
      .mutation(api.messages.post, { channel: "c!", body: "new" }, {
        optimisticUpdate: (store) => {
          for (const q of store.getAllQueries(api.messages.docs)) {
            listed.push(q.args);
            store.setQuery(api.messages.docs, q.args, [...(q.value ?? []), { _id: "tmp", channel: "c!", body: "optimistic" }]);
          }
        },
      })
      .catch(() => {});
    expect(listed).toEqual([{ channel: "c" }]);
    expect(a.last()!.value!.map((m) => m.body)).toContain("optimistic");
    client.close();
  });

  it("composePlugins calls mutationArgs on its plugin (`this`), like the other hooks (CodeRabbit)", async () => {
    const s = server();
    class Tagger implements ClientPlugin {
      readonly name = "tagger";
      private readonly tag = "t:";
      mutationArgs(args: Record<string, unknown>) {
        return { wireArgs: { ...args, body: this.tag + String(args.body) } };
      }
    }
    const client = makeClient(s, { plugins: [composePlugins(new Tagger(), { name: "other" })] });
    await client.mutation(api.messages.post, { channel: "c", body: "x" });
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["t:x"]);
    client.close();
  });

  it("N5: a mutationArgs that re-enters (another mutation, then a throw) never sends the app's args, and drops only its own call", async () => {
    const s = server();
    const storage = new MemoryPendingStorage();
    let client!: ReturnType<typeof makeClient>;
    let inner: Promise<unknown> | undefined;
    const plugin: ClientPlugin = {
      name: "reenter",
      mutationArgs: (args) => {
        if (args.body === "outer secret") {
          // Re-entrancy: another mutation queued from inside the hook, then the outer call refused.
          inner = client.mutation(api.messages.post, { channel: "c", body: "inner" });
          throw new Error("refused");
        }
        return { wireArgs: mapBodies(args) as Record<string, unknown> };
      },
    };
    client = makeClient(s, { plugins: [plugin], storage });
    await expect(client.mutation(api.messages.post, { channel: "c", body: "outer secret" })).rejects.toBeDefined();
    await inner;
    await until(() => s.rows(SHARD, "messages").length === 1);
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual([rot("inner")]);
    expect(JSON.stringify(s.rows(SHARD, "messages"))).not.toContain("outer secret");
    client.close();
  });

  it("a mutation the hook queues re-entrantly goes out after the outer one (its place is taken before the hook, CodeRabbit)", async () => {
    const s = server();
    let client!: ReturnType<typeof makeClient>;
    let inner: Promise<unknown> | undefined;
    const plugin: ClientPlugin = {
      name: "reenter",
      mutationArgs: (args) => {
        if (args.body === "outer") inner = client.mutation(api.messages.post, { channel: "c", body: "inner" });
        return { wireArgs: args };
      },
    };
    client = makeClient(s, { plugins: [plugin] });
    await client.mutation(api.messages.post, { channel: "c", body: "outer" });
    await inner;
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["outer", "inner"]);
    // A refused outer call releases its place: the inner one still goes out.
    const refusing: ClientPlugin = {
      name: "reenter-refused",
      mutationArgs: (args) => {
        if (args.body === "outer2") {
          inner = client.mutation(api.messages.post, { channel: "c", body: "inner2" });
          throw new Error("refused");
        }
        return { wireArgs: args };
      },
    };
    client.close();
    client = makeClient(s, { plugins: [refusing] });
    await expect(client.mutation(api.messages.post, { channel: "c", body: "outer2" })).rejects.toBeDefined();
    await inner;
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["outer", "inner", "inner2"]);
    client.close();
  });

  it("without a WebSocket, hydrate decodes with result; a lock (refresh(true)) drops those values, also a decode in flight (CodeRabbit)", async () => {
    const s = server();
    s.mutateDirect(SHARD, "messages:post", { channel: "c", body: "uryyb" });
    let host!: ClientPluginHost;
    let hold: (() => void) | undefined;
    const plugin: ClientPlugin = {
      name: "rot13",
      attach: (h) => (host = h),
      result: (v) => (hold ? new Promise((r) => (hold = () => r(mapBodies(v)))) : mapBodies(v)),
    };
    const client = makeClient(s, { WebSocket: null, plugins: [plugin] });
    const entry = await client.fetchForHydration(api.messages.docs, { channel: "c" });
    await client.hydrate(entry);
    const w = client.watchQuery(api.messages.docs, { channel: "c" });
    expect(w.getSnapshot().value!.map((m) => m.body)).toEqual(["hello"]);
    // The wire value is what goes to the browser.
    expect(client.dehydrate()[0]!.value).toEqual([expect.objectContaining({ body: "uryyb" })]);
    host.refresh(true);
    expect(w.getSnapshot().status).toBe("loading");
    // A decode still running when the lock comes never puts its plaintext back.
    const placeholder = () => {};
    hold = placeholder;
    const decoding = client.hydrate(entry);
    expect(decoding).toBeDefined();
    await until(() => hold !== placeholder);
    host.refresh(true);
    hold();
    await decoding;
    expect(w.getSnapshot().status).toBe("loading");
    client.close();
  });

  it("confirm has the last word at the mutation's turn: the same args, new ones (asked again), or a throw (dropped)", async () => {
    const s = server();
    const asked: string[] = [];
    const plugin: ClientPlugin = {
      name: "confirming",
      mutationArgs: (args) => ({
        wireArgs: args,
        confirm: (w) => {
          asked.push(String(w.body));
          if (w.body === "refuse") throw new Error("stale");
          return w.body === "old" ? Promise.resolve({ ...w, body: "new" }) : undefined;
        },
      }),
    };
    const client = makeClient(s, { plugins: [plugin], storage: new MemoryPendingStorage() });
    const a = client.mutation(api.messages.post, { channel: "c", body: "old" });
    const b = client.mutation(api.messages.post, { channel: "c", body: "refuse" });
    const c = client.mutation(api.messages.post, { channel: "c", body: "kept" });
    await a;
    await expect(b).rejects.toBeDefined();
    await c;
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["new", "kept"]);
    expect(asked).toEqual(["old", "new", "refuse", "kept"]);
    client.close();
  });

  it("a confirm promise resolving to no args drops that call (never sends undefined args) and the next one still goes (Mira)", async () => {
    const s = server();
    const plugin: ClientPlugin = {
      name: "confirming",
      mutationArgs: (args) => ({
        wireArgs: args,
        confirm: (w) => (w.body === "lost" ? (Promise.resolve(undefined) as unknown as Promise<Record<string, unknown>>) : undefined),
      }),
    };
    const client = makeClient(s, { plugins: [plugin], storage: new MemoryPendingStorage() });
    const a = client.mutation(api.messages.post, { channel: "c", body: "lost" });
    const b = client.mutation(api.messages.post, { channel: "c", body: "kept" });
    await expect(a).rejects.toThrow(/must resolve to the new args/);
    await b;
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["kept"]);
    client.close();
  });

  it("a hook that re-enters and returns new optimistic args: the update runs again with them (CodeRabbit)", async () => {
    const s = server();
    let client!: ReturnType<typeof makeClient>;
    let inner: Promise<unknown> | undefined;
    const update = (store: Parameters<NonNullable<Parameters<typeof client.mutation>[2]>["optimisticUpdate"] & {}>[0], args: { channel: string; body: string; id?: string }) =>
      store.updateQuery(api.messages.docs, { channel: "c" }, (cur) => [...cur, { _id: `tmp-${args.id ?? "none"}`, channel: "c", body: args.body }]);
    const plugin: ClientPlugin = {
      name: "reenter",
      mutationArgs: (args) => {
        if (args.body !== "outer") return { wireArgs: args };
        // The inner call's recompute runs the outer update with the app's args (no id yet).
        inner = client.mutation(api.messages.post, { channel: "c", body: "inner" }, { optimisticUpdate: update });
        const withId = { ...args, id: "gen1" };
        return { wireArgs: withId, optimisticArgs: withId };
      },
    };
    client = makeClient(s, { plugins: [plugin] });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    s.open(SHARD).forEach((x) => x.holdIncoming());
    void client.mutation(api.messages.post, { channel: "c", body: "outer" }, { optimisticUpdate: update }).catch(() => {});
    await tick(10);
    expect(a.last()!.value!.map((m) => m._id)).toEqual(["tmp-gen1", "tmp-none"]);
    inner?.catch(() => {});
    client.close();
  });

  it("a hook that re-enters and then throws rolls back its call's optimistic effect (CodeRabbit)", async () => {
    const s = server();
    let client!: ReturnType<typeof makeClient>;
    let inner: Promise<unknown> | undefined;
    const update = (store: Parameters<NonNullable<Parameters<typeof client.mutation>[2]>["optimisticUpdate"] & {}>[0], args: { channel: string; body: string }) =>
      store.updateQuery(api.messages.docs, { channel: "c" }, (cur) => [...cur, { _id: `tmp-${args.body}`, channel: "c", body: args.body }]);
    const plugin: ClientPlugin = {
      name: "reenter",
      mutationArgs: (args) => {
        if (args.body === "outer") {
          // The inner call's optimistic recompute runs the outer call's update too.
          inner = client.mutation(api.messages.post, { channel: "c", body: "inner" }, { optimisticUpdate: update });
          throw new Error("refused");
        }
        return { wireArgs: args };
      },
    };
    client = makeClient(s, { plugins: [plugin] });
    const a = collect<Msg[]>();
    client.subscribe(api.messages.docs, { channel: "c" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    // Nothing reaches the server: the inner call stays pending (as offline), nothing else recomputes.
    s.open(SHARD).forEach((x) => x.holdIncoming());
    await expect(client.mutation(api.messages.post, { channel: "c", body: "outer" }, { optimisticUpdate: update })).rejects.toBeDefined();
    expect(a.last()!.value!.map((m) => m.body)).toEqual(["inner"]);
    inner?.catch(() => {});
    client.close();
  });

  it("composePlugins refuses a plugin transforming args after one that confirms them (its check would be lost, CodeRabbit)", async () => {
    const s = server();
    const confirming = (async: boolean): ClientPlugin => ({
      name: "confirming",
      mutationArgs: (args) => {
        const m = { wireArgs: args, optimisticArgs: args, confirm: () => undefined };
        return async ? Promise.resolve(m) : m;
      },
    });
    const later: ClientPlugin = { name: "later", mutationArgs: (args) => ({ wireArgs: { ...args, body: `${String(args.body)}!` } }) };
    for (const async of [false, true]) {
      const client = makeClient(s, { plugins: [composePlugins(confirming(async), later)] });
      await expect(client.mutation(api.messages.post, { channel: "c", body: "x" })).rejects.toBeDefined();
      client.close();
    }
    // The other order (the confirming plugin nearest the wire) works.
    const ok = makeClient(s, { plugins: [composePlugins(later, confirming(true))] });
    await ok.mutation(api.messages.post, { channel: "c", body: "y" });
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["y!"]);
    ok.close();
  });

  it("nested compositions keep a placeholder confirm's meaning: no confirm behind it, the later plugin runs (CodeRabbit)", async () => {
    const s = server();
    const a: ClientPlugin = { name: "a", mutationArgs: (args) => ({ wireArgs: Promise.resolve(args), optimisticArgs: args }) };
    const b: ClientPlugin = { name: "b", mutationArgs: (args) => ({ wireArgs: args }) };
    const c: ClientPlugin = { name: "c", mutationArgs: (args) => ({ wireArgs: { ...args, body: `${String(args.body)}!` } }) };
    const client = makeClient(s, { plugins: [composePlugins(composePlugins(a, b), c)] });
    await client.mutation(api.messages.post, { channel: "c", body: "x" });
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["x!"]);
    client.close();
    // Through an asynchronous wrapper too (a placeholder behind a placeholder).
    const deep = makeClient(s, { plugins: [composePlugins(a, composePlugins(a, b), c)] });
    await deep.mutation(api.messages.post, { channel: "c", body: "z" });
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["x!", "z!"]);
    deep.close();
    // A real confirm behind the nested placeholder is still never lost.
    const d: ClientPlugin = { name: "d", mutationArgs: (args) => Promise.resolve({ wireArgs: args, confirm: () => undefined }) };
    const refused = makeClient(s, { plugins: [composePlugins(composePlugins(a, d), c)] });
    await expect(refused.mutation(api.messages.post, { channel: "c", body: "y" })).rejects.toBeDefined();
    refused.close();
    const refusedDeep = makeClient(s, { plugins: [composePlugins(a, composePlugins(a, d), c)] });
    await expect(refusedDeep.mutation(api.messages.post, { channel: "c", body: "w" })).rejects.toBeDefined();
    refusedDeep.close();
  });

  it("discardPending releases a sealing mutation's place: the next ones are not blocked by a hook that never settles (CodeRabbit)", async () => {
    const s = server();
    const plugin: ClientPlugin = {
      name: "stuck",
      mutationArgs: (args) => ({ wireArgs: args.body === "stuck" ? new Promise<Record<string, unknown>>(() => {}) : args }),
    };
    const client = makeClient(s, { plugins: [plugin] });
    const a = client.mutation(api.messages.post, { channel: "c", body: "stuck" });
    a.catch(() => {});
    await tick(5);
    expect(await client.discardPending()).toBe(1);
    await expect(a).rejects.toBeDefined();
    await client.mutation(api.messages.post, { channel: "c", body: "next" });
    expect(s.rows(SHARD, "messages").map((m) => m.body)).toEqual(["next"]);
    client.close();
  });


  it("retry: a refused call queued again with the args the plugin gives (a new mid); not for restored ones, nor under composePlugins with two transformers", async () => {
    const s = server();
    s.mutations["messages:post"] = (db, { channel, body }) => {
      if (body === "taken") throw new FakeFunctionError("DocumentExists", "insert(): taken");
      const id = db.insert("messages", { channel, body });
      return db.all<Msg>("messages").find((m) => m._id === id);
    };
    const asked: Array<{ fn: string; body: unknown; code: unknown }> = [];
    const retrying = (name: string): ClientPlugin => ({
      name,
      mutationArgs: (args) => ({ wireArgs: { ...args } }),
      retry: (m, e) => {
        asked.push({ fn: m.fn, body: m.args.body, code: (e as { code?: unknown }).code });
        return (e as { code?: unknown }).code === "DocumentExists" ? Promise.resolve({ channel: m.args.channel, body: "fresh" }) : undefined;
      },
    });
    const storage = new MemoryPendingStorage();
    const client = makeClient(s, { plugins: [retrying("r")], storage });
    const value = await client.mutation(api.messages.post, { channel: "c", body: "taken" });
    expect(value).toMatchObject({ body: "fresh" });
    expect(asked).toEqual([{ fn: "messages:post", body: "taken", code: "DocumentExists" }]);
    const mids = s.history.flatMap((ws) => ws.sent).flatMap((m) => (m !== "ping" && m.t === "mut" ? [m.mid] : []));
    expect(new Set(mids).size).toBe(2);
    // Another refusal is the call's (`retry` answered undefined).
    await expect(client.mutation(api.messages.edit, { id: "nope", body: "x" })).rejects.toMatchObject({ code: "not_found" });
    expect(await storage.load()).toEqual([]);
    client.close();

    // Two plugins that transform args: no retry (the wire args are not the first one's output).
    asked.length = 0;
    const two = makeClient(s, { plugins: [composePlugins(retrying("a"), retrying("b"))] });
    await expect(two.mutation(api.messages.post, { channel: "c", body: "taken" })).rejects.toMatchObject({ code: "DocumentExists" });
    expect(asked).toEqual([]);
    two.close();

    // A restored mutation (no caller): `retry` is not asked, `onRestoredMutationResult` hears the refusal.
    const restored = new MemoryPendingStorage();
    await restored.put({ mid: "old-1", shard: SHARD, fn: "messages:post", args: { channel: "c", body: "taken" }, createdAt: Date.now() });
    const results: unknown[] = [];
    const again = makeClient(s, { plugins: [retrying("r")], storage: restored, onRestoredMutationResult: (_r, out) => results.push(out) });
    await until(() => results.length === 1);
    expect(results[0]).toMatchObject({ ok: false, error: { code: "DocumentExists" } });
    expect(asked).toEqual([]);
    again.close();
  });
});
