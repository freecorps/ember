/**
 * EmberClient against the real runtime (Shard DO, hibernation WebSockets) and the real `@freecorps/ember-server` engine,
 * running `packages/runtime/test/app.ts` in workerd.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { EmberClient, memorySnapshotCache, mutateOverHttp, unsafeRef, watchAuth, watchPaginatedQuery, type QuerySnapshot } from "../../src/index.ts";
import { SelfWebSocket } from "./socket.ts";
import { auth } from "./worker.ts";

type Row = { _id: string; body: string; channel: string; n?: bigint; blob?: Uint8Array };

describe("EmberClient over a real WebSocket in workerd", () => {
  it("subscribes, confirms an optimistic mutation via patch.mids, and round-trips bigint/bytes", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      // These follow the socket's frames exactly; the HTTP-first path has its own test below.
      httpFirst: false,
      auth: () => "good:alice",
    });
    const seen: Array<QuerySnapshot<Row[]> & { pending: number }> = [];
    const off = client.subscribe(unsafeRef("messages:list"), { channel: "c" }, {}, (s: QuerySnapshot<Row[]>) =>
      seen.push({ ...s, pending: client.connectionState().pendingMutations }),
    );
    await expect.poll(() => seen.at(-1)?.status).toBe("success");
    expect(seen.at(-1)!.value).toEqual([]);

    const n = 2n ** 62n + 1n; // beyond Number.MAX_SAFE_INTEGER
    const blob = new Uint8Array([0, 1, 255]);
    const id = await client.mutation(unsafeRef("messages:send"), { channel: "c", body: "hi", n, blob }, {
      optimisticUpdate: (store, args) => {
        const cur = (store.getQuery(unsafeRef("messages:list"), { channel: "c" }) ?? []) as Row[];
        store.setQuery(unsafeRef("messages:list"), { channel: "c" }, [...cur, { _id: "optimistic", ...args }]);
      },
    });
    expect(id).toMatch(/^messages_/);

    // optimistic first, then the confirmed row (from the patch listing our mid), never both. The patch and the mres
    // come in one batch frame, and listeners see the frame's final state: the mutation is already settled by then.
    const ids = seen.map((s) => s.value?.map((r) => r._id));
    expect(ids).toEqual([[], ["optimistic"], [id]]);
    expect(seen[1]!.optimistic).toBe(true);
    expect(seen[2]).toMatchObject({ optimistic: false });
    expect(seen[2]!.pending).toBeLessThanOrEqual(1);

    const row = seen[2]!.value![0]!;
    expect(row.n).toBe(n);
    expect(row.blob).toEqual(blob);
    expect(row).toMatchObject({ body: "hi", author: "alice" });

    // HTTP and socket one-shots use the same tagged JSON.
    const viaHttp = (await client.query(unsafeRef("messages:list"), { channel: "c" }, { transport: "http" })) as Row[];
    expect(viaHttp[0]!.n).toBe(n);
    const viaSocket = await client.query(unsafeRef("messages:list"), { channel: "c" });
    expect(viaSocket).toEqual(viaHttp);
    const socket = SelfWebSocket.log.at(-1)!;
    // Feature "batch": the `q` may ride in an array frame with other messages of its turn.
    const flat = (frames: any[]) => frames.flatMap((m) => (Array.isArray(m) ? m : [m]));
    expect(flat(socket.sent).some((m) => m.t === "q" && m.fn === "messages:list")).toBe(true);
    expect(flat(socket.received).some((m) => m.t === "qres" && m.ok)).toBe(true);

    // Actions run in the Worker and reach the shard through ctx.runMutation/runQuery.
    const r = (await client.action(unsafeRef("actions:combo"), { channel: "c" })) as { n: number; who: string; nested: number; shard: string };
    expect(r).toMatchObject({ n: 2, who: "alice", nested: 42, shard });
    await expect(client.action(unsafeRef("actions:broken"), {})).rejects.toMatchObject({ code: "FunctionNotFound" });
    await expect.poll(() => seen.at(-1)?.value?.length).toBe(2);
    off();
    client.close();
  });

  it('reconnect: the pipelined resume carries the "ident" tag and the shard answers unchanged', async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    SelfWebSocket.log = [];
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      httpFirst: false,
      backoff: { initialMs: 5, maxMs: 20 },
      auth: () => "good:alice",
    });
    const seen: Array<QuerySnapshot<unknown>> = [];
    client.subscribe(unsafeRef("auth:whoami"), {}, {}, (s: QuerySnapshot<unknown>) => seen.push(s));
    await expect.poll(() => seen.at(-1)?.value).toBe("alice");
    const first = SelfWebSocket.log[0]!;
    expect(first.received.find((m) => m.t === "ready").features).toContain("ident");
    const ik = first.received.find((m) => m.t === "snap").ik;
    expect(typeof ik).toBe("string");

    first.drop();
    await expect.poll(() => SelfWebSocket.log[1]?.received.some((m) => m.t === "snap")).toBe(true);
    const second = SelfWebSocket.log[1]!;
    expect(second.sent.slice(0, 2).map((m) => m.t)).toEqual(["hello", "sub"]); // pipelined, before ready
    expect(second.sent[1].resume).toMatchObject({ ik });
    expect(second.received.find((m) => m.t === "snap")).toMatchObject({ unchanged: true });
    expect(seen.at(-1)!.value).toBe("alice");
    client.close();
  });

  it("httpFirst: the first value over HTTP, then the socket resumes from it (unchanged), against the real shard", async () => {
    const shard = `org:hf-${crypto.randomUUID()}`;
    const seed = new EmberClient({ url: "http://ember", WebSocket: SelfWebSocket, fetch: ((i: RequestInfo | URL, init?: RequestInit) => SELF.fetch(i as any, init as any)) as typeof fetch, connectivity: null, defaultShard: shard, heartbeat: false });
    await seed.mutation(unsafeRef("messages:send"), { channel: "hf", body: "first" });
    seed.close();
    const httpCalls: string[] = [];
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        httpCalls.push(new URL(String(input)).pathname);
        return SELF.fetch(input as any, init as any);
      }) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      auth: () => "good:alice",
    });
    const log = SelfWebSocket.log.length;
    const seen: unknown[] = [];
    client.subscribe(unsafeRef("messages:list"), { channel: "hf" }, {}, (s) => s.status === "success" && seen.push((s.value as Row[]).map((r) => r.body)));
    await vi.waitFor(() => {
      const ws = SelfWebSocket.log.slice(log).at(-1);
      if (!ws?.received.some((m) => m.t === "snap")) throw new Error("no snap yet");
    });
    expect(httpCalls).toContain("/api/query");
    expect(seen[0]).toEqual(["first"]);
    const ws = SelfWebSocket.log.slice(log).at(-1)!;
    expect(ws.sent.find((m) => m.t === "sub")).toMatchObject({ resume: { epoch: expect.any(String), ik: expect.any(String) } });
    expect(ws.received.find((m) => m.t === "snap")).toMatchObject({ unchanged: true });
    await client.mutation(unsafeRef("messages:send"), { channel: "hf", body: "second" });
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["first", "second"]));
    client.close();
  });

  it("a query with a signed URL in its value: the whole value at each `sub`, first load and reconnect alike, and no `sub` more for it", async () => {
    const shard = `org:url-${crypto.randomUUID()}`;
    const log = SelfWebSocket.log.length;
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      backoff: { initialMs: 5, maxMs: 20 },
      auth: () => "good:alice",
    });
    const { storageId } = (await client.mutation(unsafeRef("files:generate"), { contentType: "text/plain", size: 5 })) as { storageId: string };
    const id = await client.mutation(unsafeRef("files:add"), { title: "cat", file: storageId });
    expect(await env.SHARD.get(env.SHARD.idFromName(shard)).fileReady(shard, storageId, { size: 5, etag: "e" })).toMatchObject({ ok: true });
    // (Else the confirmation alone, at the version that the client holds, has the value sent whole.)
    await client.mutation(unsafeRef("messages:send"), { channel: "other", body: "x" });
    const seen: unknown[] = [];
    client.subscribe(unsafeRef("files:url"), { id }, {}, (s) => s.status === "success" && seen.push(s.value));
    const flat = (frames: any[]) => frames.flatMap((m) => (Array.isArray(m) ? m : [m]));
    const sockets = () => SelfWebSocket.log.slice(log);
    const snaps = (n: number) => flat(sockets()[n]?.received ?? []).filter((m) => m.t === "snap");
    await expect.poll(() => snaps(0).length).toBe(1);
    sockets()[0]!.drop();
    await expect.poll(() => snaps(1).length).toBe(1);
    // An answer to a frame sent now comes behind whatever the client asked because of the snapshot.
    await client.query(unsafeRef("files:meta"), { id: storageId }, { transport: "socket" });
    expect(snaps(1)).toEqual([expect.objectContaining({ value: expect.stringMatching(/^\/api\/storage\/get\?/) })]);
    expect(snaps(1)[0].unchanged).toBeUndefined();
    const subs = sockets().map((s) => flat(s.sent).filter((m) => m.t === "sub"));
    expect(subs.map((s) => s.length)).toEqual([1, 1]);
    expect(subs[1]![0].resume).toMatchObject({ epoch: expect.any(String), ik: expect.any(String) });
    // The same value again is no news for the page.
    expect(new Set(seen).size).toBe(seen.length);
    client.close();
  });

  it("httpFirst batched: N subscriptions in one POST /api/query/batch, and the shard hands each run to its sub", async () => {
    const shard = `org:hfb-${crypto.randomUUID()}`;
    const seed = new EmberClient({ url: "http://ember", WebSocket: SelfWebSocket, fetch: ((i: RequestInfo | URL, init?: RequestInit) => SELF.fetch(i as any, init as any)) as typeof fetch, connectivity: null, defaultShard: shard, heartbeat: false });
    await seed.mutation(unsafeRef("messages:send"), { channel: "a", body: "one" });
    await seed.mutation(unsafeRef("messages:send"), { channel: "b", body: "two" });
    seed.close();
    const before = await env.SHARD.get(env.SHARD.idFromName(shard)).inspect();
    const httpCalls: string[] = [];
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        httpCalls.push(new URL(String(input)).pathname);
        return SELF.fetch(input as any, init as any);
      }) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      auth: () => "good:alice",
    });
    const log = SelfWebSocket.log.length;
    const seen = new Map<string, unknown>();
    for (const channel of ["a", "b", "c"]) client.subscribe(unsafeRef("messages:list"), { channel }, {}, (s) => s.status === "success" && seen.set(channel, (s.value as Row[]).map((r) => r.body)));
    client.subscribe(unsafeRef("auth:whoami"), {}, {}, (s) => s.status === "success" && seen.set("me", s.value));
    await vi.waitFor(() => {
      const ws = SelfWebSocket.log.slice(log).at(-1);
      if ((ws?.received.filter((m) => m.t === "snap").length ?? 0) < 4) throw new Error("no snaps yet");
    });
    expect(httpCalls).toEqual(["/api/query/batch"]);
    expect(seen).toEqual(new Map<string, unknown>([["a", ["one"]], ["b", ["two"]], ["c", []], ["me", "alice"]]));
    const ws = SelfWebSocket.log.slice(log).at(-1)!;
    for (const m of ws.received.filter((m) => m.t === "snap")) expect(m).toMatchObject({ unchanged: true });
    expect(ws.received.find((m) => m.t === "ready").features).toContain("qbatch");
    const after = await env.SHARD.get(env.SHARD.idFromName(shard)).inspect();
    expect(after.stats.prefetchHits - before.stats.prefetchHits).toBe(4);
    await client.mutation(unsafeRef("messages:send"), { channel: "a", body: "three" });
    await vi.waitFor(() => expect(seen.get("a")).toEqual(["one", "three"]));
    client.close();
  });

  it("pagination: a new message on top patches the first page only (real read sets), pins answered unchanged", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    SelfWebSocket.log = [];
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      httpFirst: false,
    });
    for (let i = 0; i < 22; i++) await client.mutation(unsafeRef("messages:send"), { channel: "p", body: `m${i}` });
    const h = watchPaginatedQuery<Row>(client, unsafeRef("messages:paged"), { channel: "p" }, { initialNumItems: 5 });
    const lengths: number[] = [];
    const off = h.subscribe(() => lengths.push(h.getSnapshot().results.length));
    const bodies = () => h.getSnapshot().results.map((r) => r.body);
    for (let k = 1; k <= 4; k++) {
      await expect.poll(() => h.getSnapshot().status === "CanLoadMore" && h.getSnapshot().results.length >= k * 5).toBe(true);
      if (k < 4) h.loadMore(5);
    }
    const ws = SelfWebSocket.log.at(-1)!;
    // Four unpinned loads, four pins resumed from the value already held.
    await expect.poll(() => ws.received.filter((m) => m.t === "snap" && m.unchanged).length).toBe(4);
    expect(ws.received.filter((m) => m.t === "snap" && !m.unchanged).length).toBe(4);
    const sent0 = ws.sent.length;
    const recv0 = ws.received.length;
    lengths.length = 0;
    await client.mutation(unsafeRef("messages:send"), { channel: "p", body: "new" });
    await expect.poll(() => bodies()[0]).toBe("new");
    const sentAfter = ws.sent.slice(sent0).filter((m) => m.t === "sub" || m.t === "unsub");
    expect(sentAfter).toEqual([]);
    const received = ws.received.slice(recv0).flatMap((m) => (Array.isArray(m) ? m : [m]));
    expect(received.filter((m) => m.t === "snap")).toEqual([]);
    const patches = received.filter((m) => m.t === "patch");
    expect(patches.flatMap((p) => p.changes).length).toBe(1);
    expect(Math.min(...lengths)).toBeGreaterThanOrEqual(20);
    expect(bodies()).toEqual(["new", ...Array.from({ length: 20 }, (_, i) => `m${21 - i}`)]);
    off();
    client.close();
  });

  it("snapshot cache: a reopened client paints its cached value and resumes over the socket (real shard): unchanged, no HTTP", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    const cache = memorySnapshotCache();
    const requests: Array<Record<string, unknown>> = [];
    const responses: Array<Record<string, unknown>> = [];
    const make = () =>
      new EmberClient({
        url: "http://ember",
        WebSocket: SelfWebSocket,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          requests.push(JSON.parse(String(init?.body ?? "{}")));
          const res = await SELF.fetch(input as any, init as any);
          const text = await res.text();
          responses.push(JSON.parse(text));
          return new Response(text, { status: res.status, headers: res.headers as any });
        }) as typeof fetch,
        connectivity: null,
        defaultShard: shard,
        heartbeat: false,
        snapshotCache: cache,
      });
    const a = make();
    await a.mutation(unsafeRef("messages:send"), { channel: "k", body: "kept" });
    const s1: QuerySnapshot[] = [];
    a.subscribe(unsafeRef("messages:list"), { channel: "k" }, {}, (s) => s1.push(s));
    await expect.poll(() => s1.some((s) => s.status === "success" && !s.source)).toBe(true);
    a.close();
    SelfWebSocket.log = [];
    requests.length = 0;
    responses.length = 0;
    const b = make();
    const s2: QuerySnapshot[] = [];
    b.subscribe(unsafeRef("messages:list"), { channel: "k" }, {}, (s) => s2.push(s));
    expect(s2[0]).toMatchObject({ status: "success", source: "cache" });
    await expect.poll(() => s2.some((s) => s.status === "success" && !s.source)).toBe(true);
    // Already on screen from the cache: no HTTP-first request on top of the socket's resume.
    expect(requests).toEqual([]);
    const ws = SelfWebSocket.log.at(-1)!;
    await expect.poll(() => ws.received.flatMap((m) => (Array.isArray(m) ? m : [m])).filter((m) => m.t === "snap").map((m) => m.unchanged)).toEqual([true]);
    expect((s2.at(-1)!.value as Row[]).map((r) => r.body)).toEqual(["kept"]);
    b.close();
  });

  it("claims too large for a socket (#541): the client is told, starts over once and runs signed out, with no loop", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    SelfWebSocket.log = [];
    const errors: string[] = [];
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      heartbeat: false,
      httpFirst: false,
      backoff: { initialMs: 5, maxMs: 20 },
      auth: () => "good:alice",
      onError: (e) => errors.push(e.code),
    });
    const seen: unknown[] = [];
    client.subscribe(unsafeRef("auth:whoami"), {}, {}, (s: QuerySnapshot<unknown>) => s.status === "success" && seen.push(s.value));
    await expect.poll(() => seen.at(-1)).toBe("alice");
    // A fetcher that makes a new token at each call: the one that could loop.
    let n = 0;
    client.setAuth(() => `large:bob:${n++}`);
    await expect.poll(() => seen.at(-1)).toBeNull();
    await new Promise((r) => setTimeout(r, 500));
    expect(SelfWebSocket.log).toHaveLength(2);
    expect(errors).toEqual(["unauthenticated", "unauthenticated"]);
    expect(n).toBeLessThanOrEqual(2);
    expect(seen).not.toContain("bob");
    // Smaller claims: signed in again, on the same socket.
    client.setAuth(() => "good:carol");
    await expect.poll(() => seen.at(-1)).toBe("carol");
    expect(SelfWebSocket.log).toHaveLength(2);
    client.close();
  });

  it("a token that cannot be checked (#651): the client stays signed in, keeps what it has cached, and comes back by itself", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    const cache = memorySnapshotCache();
    const errors: string[] = [];
    const tokenOf = (sub: string) => `x.${btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 300 })).replace(/=+$/, "")}.good`;
    const open = () =>
      new EmberClient({
        url: "http://ember",
        WebSocket: SelfWebSocket,
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
        connectivity: null,
        defaultShard: shard,
        heartbeat: false,
        httpFirst: false,
        snapshotCache: cache,
        backoff: { initialMs: 5, maxMs: 20 },
        auth: () => tokenOf("alice"),
        onError: (e) => errors.push(e.code),
      });
    const watch = (client: EmberClient) => {
      const seen: unknown[] = [];
      client.subscribe(unsafeRef("auth:whoami"), {}, {}, (s: QuerySnapshot<unknown>) => s.value !== undefined && seen.push(s.value));
      return seen;
    };
    const first = open();
    const before = watch(first);
    await expect.poll(() => before.at(-1)).toBe("alice");
    first.close();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      auth.down = true;
      const client = open();
      const seen = watch(client);
      await expect.poll(() => errors.length).toBeGreaterThan(2);
      expect(new Set(errors)).toEqual(new Set(["auth_unavailable"]));
      expect(client.connectionState().shards[shard]).not.toBe("open");
      expect(seen).toEqual(["alice"]);
      const sent = client.mutation(unsafeRef("messages:send"), { channel: "c", body: "hi" });
      auth.down = false;
      await expect.poll(() => client.connectionState().shards[shard]).toBe("open");
      await sent;
      // A new token on the open socket, unchecked for a while: the same.
      auth.down = true;
      const n = errors.length;
      client.setAuth(() => tokenOf("alice2"));
      await expect.poll(() => errors.length).toBeGreaterThan(n);
      auth.down = false;
      await expect.poll(() => seen.at(-1)).toBe("alice2");
      // Never as nobody.
      expect(new Set(seen)).toEqual(new Set(["alice", "alice2"]));
      const rows = (await client.query(unsafeRef("messages:list"), { channel: "c" })) as Array<{ author: string }>;
      expect(rows.map((r) => r.author)).toEqual(["alice"]);
      client.close();
    } finally {
      auth.down = false;
      vi.restoreAllMocks();
    }
  });

  it("mutateOverHttp: one POST; an answer lost after the commit is an unknown outcome, never a second row", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    const posts: string[] = [];
    let lose = false;
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push(new URL(input as string).pathname);
        const res = await SELF.fetch(input as any, init as any);
        if (!lose) return res;
        await res.text();
        throw new TypeError("connection lost");
      }) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      auth: () => "good:alice",
    });
    const send = unsafeRef<"mutation">("messages:send");
    const bodies = async () => ((await client.query(unsafeRef("messages:list"), { channel: "c" })) as Row[]).map((r) => r.body);
    const n = 2n ** 62n + 1n;
    expect(await mutateOverHttp(client, send, { channel: "c", body: "one", n })).toMatch(/^messages_/);
    await expect(mutateOverHttp(client, send, { channel: "c", body: "fail" })).rejects.toMatchObject({ outcome: "rejected" });
    lose = true;
    await expect(mutateOverHttp(client, send, { channel: "c", body: "two" })).rejects.toMatchObject({ code: "network_error", outcome: "unknown" });
    lose = false;
    expect(posts).toEqual(["/api/mutation", "/api/mutation", "/api/mutation"]);
    // The lost one had run, once.
    expect(await bodies()).toEqual(["one", "two"]);
    const rows = (await client.query(unsafeRef("messages:list"), { channel: "c" })) as Array<Row & { author: string }>;
    expect(rows[0]).toMatchObject({ n, author: "alice" });
    client.close();
  });

  it("mutateOverHttp with a token the server refuses writes nothing, and watchAuth says so without a socket", async () => {
    const sockets = SelfWebSocket.log.length;
    const shard = `org:it-${crypto.randomUUID()}`;
    const tokens = ["bad:alice", "bad:alice"];
    const client = new EmberClient({
      url: "http://ember",
      WebSocket: SelfWebSocket,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
      connectivity: null,
      defaultShard: shard,
      auth: () => tokens.shift() ?? "bad:alice",
    });
    const auth = watchAuth(client);
    const seen = [auth.getSnapshot().status];
    auth.subscribe(() => seen.push(auth.getSnapshot().status));
    await expect(mutateOverHttp(client, unsafeRef<"mutation">("messages:send"), { channel: "c", body: "hi" })).rejects.toMatchObject({ code: "unauthenticated", outcome: "rejected" });
    expect(seen).toEqual(["loading", "authenticated", "refused"]);
    client.setAuth(() => "good:bob");
    await expect.poll(() => auth.getSnapshot().status).toBe("authenticated");
    expect(await client.query(unsafeRef("messages:list"), { channel: "c" })).toEqual([]);
    expect(SelfWebSocket.log.length).toBe(sockets);
    client.close();
  });

  it("watchAuth over a socket: a refused hello runs signed out and says so; a new source signs it in", async () => {
    const shard = `org:it-${crypto.randomUUID()}`;
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const client = new EmberClient({
        url: "http://ember",
        WebSocket: SelfWebSocket,
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as any, init as any)) as typeof fetch,
        connectivity: null,
        defaultShard: shard,
        heartbeat: false,
        httpFirst: false,
        auth: () => "bad:alice",
      });
      const auth = watchAuth(client);
      const states: string[] = [];
      auth.subscribe(() => states.push(auth.getSnapshot().status));
      const who: unknown[] = [];
      client.subscribe(unsafeRef("auth:whoami"), {}, {}, (s: QuerySnapshot<unknown>) => s.value !== undefined && who.push(s.value));
      await expect.poll(() => auth.getSnapshot().status).toBe("refused");
      await expect.poll(() => who).toEqual([null]);
      client.setAuth(() => "good:bob");
      await expect.poll(() => who.at(-1)).toBe("bob");
      expect(auth.getSnapshot()).toEqual({ status: "authenticated", refreshing: false });
      client.clearAuth();
      expect(auth.getSnapshot().status).toBe("unauthenticated");
      await expect.poll(() => who.at(-1)).toBe(null);
      expect(states).toEqual(["authenticated", "refused", "loading", "authenticated", "unauthenticated"]);
      client.close();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
