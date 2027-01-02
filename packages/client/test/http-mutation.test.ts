// `mutateOverHttp`: one `POST /api/mutation`, sent once. What the caller learns when the answer is lost, and the only case
// it is sent again: a token refused before anything ran.
import { describe, expect, it, vi } from "vitest";
import { v } from "@freecorps/ember-values";
import { composePlugins, EmberClient, MemoryPendingStorage, mutateOverHttp, unsafeRef, type EmberClientOptions, type EmberError, type PendingMutationRecord } from "../src/index.ts";
import { makeClient, messagesServer, SHARD, tick } from "./helpers.ts";

const send = unsafeRef<"mutation">("messages:send");
const EXP = 4_000_000_000;

/** A client whose `fetch` answers `answers` in turn. */
function client(answers: Array<() => Response | Promise<Response>>, opts: Partial<EmberClientOptions> = {}) {
  const sent: Array<{ url: string; authorization: string | null; body: unknown }> = [];
  const c = new EmberClient({
    url: "https://ember.test",
    WebSocket: null,
    connectivity: null,
    defaultShard: SHARD,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return await answers.shift()!();
    }) as unknown as typeof fetch,
    ...opts,
  });
  return { c, sent };
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });
const refusal = (code: string, more: object = {}) => ({ ok: false, error: { code, message: code, ...more } });

describe("mutateOverHttp", () => {
  it("runs the mutation with the client's token and shard, and opens no socket", async () => {
    const server = messagesServer();
    const c = makeClient(server, { auth: () => `user:ana:${EXP}` });
    const id = await mutateOverHttp(c, send, { channel: "a", body: "hi" });
    expect(server.rows(SHARD, "messages")).toMatchObject([{ _id: id, channel: "a", body: "hi" }]);
    await mutateOverHttp(c, send, { channel: "a", body: "there" }, { shard: "org:other" });
    expect(server.rows("org:other", "messages")).toHaveLength(1);
    expect(server.httpRequests.map((r) => [r.path, r.authorization])).toEqual(Array(2).fill(["/api/mutation", `Bearer user:ana:${EXP}`]));
    expect(server.history).toHaveLength(0);
    expect(c.connectionState().pendingMutations).toBe(0);
    c.close();
  });

  it("the function's own error: rejected, nothing was written (its codes are the app's, so it is told by `kind`)", async () => {
    const { c } = client([json(refusal("MessageTooLong", { kind: "app", data: { max: 5 } }), 400), json(refusal("Error"), 400)]);
    await expect(mutateOverHttp(c, send, {})).rejects.toMatchObject({ code: "MessageTooLong", kind: "app", data: { max: 5 }, outcome: "rejected" });
    await expect(mutateOverHttp(c, send, {})).rejects.toMatchObject({ code: "Error", outcome: "rejected" });
    c.close();
  });

  it("keeps a coordinator refusal distinct from an app error with that name", async () => {
    const code = "RangeCoordinatorRequired";
    const { c, sent } = client([
      json(refusal(code, { data: { operation: "nonlocal id" } }), 400),
      json(refusal(code, { kind: "app", data: { reason: "quota" } }), 400),
    ]);
    await expect(mutateOverHttp(c, send, {})).rejects.toMatchObject({
      code, kind: "system", outcome: "rejected", data: { operation: "nonlocal id" },
    });
    await expect(mutateOverHttp(c, send, {})).rejects.toMatchObject({
      code, kind: "app", outcome: "rejected", data: { reason: "quota" },
    });
    expect(sent).toHaveLength(2);
    c.close();
  });

  const range = refusal("RangeCoordinatorRequired", { data: { operation: "scan" } });
  it.each([
    ["missing ok", { error: range.error }],
    ["null ok", { ...range, ok: null }],
    ["numeric ok", { ...range, ok: 0 }],
    ["missing message", { ...range, error: { ...range.error, message: undefined } }],
    ["non-string message", { ...range, error: { ...range.error, message: 42 } }],
  ] as const)("a 400 range refusal with %s leaves the write unknown", async (_, body) => {
    const { c, sent } = client([json(body, 400), json({ ok: true, value: "twice" })]);
    await expect(mutateOverHttp(c, send, {})).rejects.toMatchObject({ code: range.error.code, outcome: "unknown" });
    expect(sent).toHaveLength(1);
    c.close();
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ["the connection drops", () => Promise.reject(new TypeError("fetch failed")), "network_error"],
    ["the answer is cut short", () => new Response('{"ok":tr'), "bad_response"],
    ["a proxy answers a page", () => new Response("<h1>502</h1>", { status: 502 }), "bad_response"],
    ["a proxy answers JSON of its own", json({ message: "upstream timed out" }, 504), "http_504"],
    ["an answer that says neither", json({}), "http_200"],
    ["the shard failed on the way", json(refusal("unavailable"), 503), "unavailable"],
    ["the server broke", json(refusal("internal"), 500), "internal"],
    ["a gateway answers a code of its own", json({ error: { code: "502", message: "bad gateway" } }, 502), "502"],
    ["a gateway gives up", json({ error: { code: "FUNCTION_INVOCATION_TIMEOUT", message: "timeout" } }, 504), "FUNCTION_INVOCATION_TIMEOUT"],
    ["a gateway answers in the shape of Ember's", json(refusal("upstream_timeout"), 504), "upstream_timeout"],
    ["a gateway answers 4xx", json(refusal("request_timeout"), 408), "request_timeout"],
    ["a limit in front of Ember", json(refusal("rate_limited"), 429), "rate_limited"],
    ["a 400 with a code that is not Ember's", json(refusal("upstream_reset"), 400), "upstream_reset"],
    ["a code of Ember's with another status", json(refusal("ValidationError"), 502), "ValidationError"],
    ["an application's error with another status", json(refusal("MessageTooLong", { kind: "app" }), 502), "MessageTooLong"],
    ["the commit failed", json(refusal("internal"), 400), "internal"],
    ["a transaction saved halfway", json(refusal("PartialWrite"), 400), "PartialWrite"],
  ])("%s: it is sent once, and its outcome is unknown", async (_, answer, code) => {
    const { c, sent } = client([answer, json({ ok: true, value: "twice" })], { auth: () => "t" });
    await expect(mutateOverHttp(c, send, { channel: "a", body: "x" })).rejects.toMatchObject({ code, outcome: "unknown" });
    expect(sent).toHaveLength(1);
    c.close();
  });

  it.each<[string, () => Response, string]>([
    ["the shard is not registered yet", json(refusal("Unavailable"), 503), "Unavailable"],
    ["the token could not be checked", json(refusal("auth_unavailable"), 503), "auth_unavailable"],
  ])("%s: it is sent once, and was rejected", async (_, answer, code) => {
    const { c, sent } = client([answer, json({ ok: true, value: "twice" })], { auth: () => "t" });
    await expect(mutateOverHttp(c, send, { channel: "a", body: "x" })).rejects.toMatchObject({ code, outcome: "rejected" });
    expect(sent).toHaveLength(1);
    c.close();
  });

  it("a token refused before it ran: sent again with a newer one, for the same identity only", async () => {
    const jwt = (sub: string, n: number) => `x.${Buffer.from(JSON.stringify({ sub, exp: EXP + n })).toString("base64url")}.y`;
    for (const [next, times] of [[jwt("ana", 2), 2], [jwt("bob", 2), 1], [jwt("ana", 1), 1]] as const) {
      const tokens = [jwt("ana", 1), next];
      const { c, sent } = client([json(refusal("unauthenticated"), 401), json({ ok: true, value: "done" })], { auth: () => tokens.shift() ?? next });
      const r = await mutateOverHttp(c, send, { channel: "a", body: "x" }).catch((e: { outcome: string }) => e.outcome);
      expect([r, sent.length]).toEqual([times === 2 ? "done" : "rejected", times]);
      c.close();
    }
  });

  it("tokens that do not say whose they are: never sent, nor sent again, with another one", async () => {
    for (const call of [mutateOverHttp, (c: EmberClient) => c.action(unsafeRef<"action">("a:a"), {})] as Array<(c: EmberClient, ref: typeof send, args: object) => Promise<unknown>>) {
      const token = { now: "ann" };
      const { c, sent } = client([json(refusal("unauthenticated"), 401), json({ ok: true, value: 1 }), json({ ok: true, value: 2 })], { auth: () => token.now });
      await (c as unknown as { reauthAll(): Promise<void> }).reauthAll();
      const refused = call(c, send, {});
      token.now = "bea";
      await expect(refused).rejects.toMatchObject({ code: "unauthenticated" });
      expect(sent.map((s) => s.authorization)).toEqual(["Bearer ann"]);
      // The source has answered with the other one already; from here on it is hers.
      expect(await call(c, send, {})).toBe(1);
      expect(sent.at(-1)!.authorization).toBe("Bearer bea");
      // Replaced between the call and its request.
      (c as unknown as { token: string }).token = "ann";
      const late = call(c, send, {});
      (c as unknown as { token: string }).token = "bea";
      if (call === mutateOverHttp) {
        await expect(late).rejects.toMatchObject({ code: "identity_changed", outcome: "rejected" });
        expect(sent).toHaveLength(2);
      } else {
        // An action's request is made in the turn of the call: as ann, who called it.
        await late;
        expect(sent.at(-1)!.authorization).toBe("Bearer ann");
      }
      c.close();
    }
  });

  it("sends the arguments as they were at the call", async () => {
    let give!: (t: string) => void;
    const token = new Promise<string>((r) => (give = r));
    const { c, sent } = client([json({ ok: true, value: null })], { auth: () => token });
    const args = { channel: "a", body: "before" };
    const done = mutateOverHttp(c, send, args);
    args.body = "after";
    give("t");
    await done;
    expect(sent[0]!.body).toMatchObject({ args: { body: "before" } });
    c.close();
  });

  it("sends nothing: a closed client, args that are no object or not valid, a plugin that transforms mutations", async () => {
    const make = (opts: Partial<EmberClientOptions> = {}) => client([json({ ok: true, value: null })], opts);
    const closed = make();
    closed.c.close();
    await expect(mutateOverHttp(closed.c, send, {})).rejects.toMatchObject({ code: "closed" });
    const plain = make();
    for (const args of [null, [], "x"]) await expect(mutateOverHttp(plain.c, send, args as never)).rejects.toMatchObject({ code: "bad_args" });
    const checked = make({ validate: { "messages:send": v.object({ body: v.string() }).shape as never } });
    await expect(mutateOverHttp(checked.c, send, { body: 1 })).rejects.toMatchObject({ code: "ValidationError", outcome: "rejected" });
    const e2ee = make({ plugins: [composePlugins({ name: "e2ee", mutationArgs: (a) => ({ wireArgs: a }) })] });
    await expect(mutateOverHttp(e2ee.c, send, { body: "secret" })).rejects.toThrow(/plugin that transforms mutations/);
    expect([closed, plain, checked, e2ee].flatMap((x) => x.sent)).toEqual([]);
  });

  describe("it runs as who called it, or not at all", () => {
    const jwt = (sub: string, exp = EXP, n = 0) => `x.${Buffer.from(JSON.stringify({ sub, exp, n })).toString("base64url")}.y`;
    const soon = () => Math.floor(Date.now() / 1000) + 10;
    const ok = () => json({ ok: true, value: null });
    /** Both writes over HTTP follow the same rule. */
    const calls = [
      ["mutateOverHttp", (c: EmberClient) => mutateOverHttp(c, send, {})],
      ["client.action", (c: EmberClient) => c.action(unsafeRef<"action">("a:b"), {})],
    ] as const;
    const outcome = (p: Promise<unknown>) => p.then(() => "sent", (e: { code: string; outcome?: string }) => [e.code, e.outcome]);

    it.each(calls)("%s: a sign-in or a sign-out on the next line", async (name, call) => {
      for (const change of [(c: EmberClient) => c.setAuth(() => jwt("bob")), (c: EmberClient) => c.clearAuth()]) {
        const { c, sent } = client([ok(), ok()], { auth: () => jwt("ana") });
        await c.query(unsafeRef<"query">("q:q"), {});
        const p = outcome(call(c));
        change(c);
        // An action whose token is at hand leaves at once, as ana.
        if ((await p) === "sent") expect([name, sent[1]!.authorization]).toEqual(["client.action", `Bearer ${jwt("ana")}`]);
        else expect([await p, sent.length]).toEqual([["identity_changed", "rejected"], 1]);
        c.close();
      }
    });

    it.each(calls)("%s: a sign-in while it waits for the token of before", async (_, call) => {
      let give!: (t: string) => void;
      const { c, sent } = client([ok()], { auth: () => new Promise<string>((r) => (give = r)) });
      const p = outcome(call(c));
      await tick();
      const first = give;
      c.setAuth(() => jwt("bob"));
      await tick();
      first(jwt("ana"));
      expect([await p, sent.length]).toEqual([["identity_changed", "rejected"], 0]);
      c.close();
    });

    it.each(calls)("%s: the same source answers for someone else, or for nobody, as the token is due", async (_, call) => {
      for (const next of [jwt("bob"), null]) {
        let token: string | null = jwt("ana", soon());
        const { c, sent } = client([ok(), ok()], { auth: () => token });
        await c.query(unsafeRef<"query">("q:q"), {});
        token = next;
        expect([await outcome(call(c)), sent.length]).toEqual([["identity_changed", "rejected"], 1]);
        c.close();
      }
    });

    it.each(calls)("%s: a source that fails: nothing is sent, unless the token at hand is still good", async (_, call) => {
      let fails = true;
      let exp = EXP;
      const { c, sent } = client([ok(), ok(), ok()], {
        auth: () => {
          if (fails) throw new Error("offline");
          return jwt("ana", exp);
        },
      });
      expect([await outcome(call(c)), sent.length]).toEqual([["auth_failed", "rejected"], 0]);
      // In its refresh window, not past it: it goes with it.
      [fails, exp] = [false, soon()];
      await c.query(unsafeRef<"query">("q:q"), {});
      fails = true;
      expect(await outcome(call(c))).toBe("sent");
      expect(sent.map((x) => x.authorization)).toEqual(Array(2).fill(`Bearer ${jwt("ana", exp)}`));
      const now = vi.spyOn(Date, "now").mockReturnValue((exp + 1) * 1000);
      expect([await outcome(call(c)), sent.length]).toEqual([["auth_failed", "rejected"], 2]);
      now.mockRestore();
      c.close();
    });

    it.each(calls)("%s: signed out when it was called, and signed in by the same source since: it goes", async (_, call) => {
      let token: string | null = null;
      const { c, sent } = client([ok(), ok()], { auth: () => token });
      await c.query(unsafeRef<"query">("q:q"), {});
      token = jwt("ana");
      expect(await outcome(call(c))).toBe("sent");
      expect(sent[1]!.authorization).toBe(`Bearer ${token}`);
      c.close();
    });

    it.each(calls)("%s: closed while it waits for the token", async (_, call) => {
      let give!: (t: string) => void;
      const { c, sent } = client([ok()], { auth: () => new Promise<string>((r) => (give = r)) });
      const p = outcome(call(c));
      await tick();
      c.close();
      give(jwt("ana"));
      expect([await p, sent.length]).toEqual([["closed", "rejected"], 0]);
    });

    it("a sign-in as the same user while a refusal is on its way: not sent again under the new source", async () => {
      let answer!: (r: Response) => void;
      const { c, sent } = client([() => new Promise<Response>((r) => (answer = r)), ok()], { auth: () => jwt("ana") });
      const p = outcome(mutateOverHttp(c, send, {}));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      c.setAuth(() => jwt("ana", EXP, 1));
      await tick();
      answer(json(refusal("unauthenticated"), 401)());
      expect([await p, sent.length]).toEqual([["unauthenticated", "rejected"], 1]);
      c.close();
    });

    it.each([...calls, ["client.query", (c: EmberClient) => c.query(unsafeRef<"query">("q:q"), {})]] as const)("%s: a sign-in while the refused token is renewed: not sent again", async (_, call) => {
      let give!: (t: string) => void;
      let asked = 0;
      const { c, sent } = client([json(refusal("unauthenticated"), 401), ok()], { auth: () => (asked++ ? new Promise<string>((r) => (give = r)) : jwt("ana")) });
      const p = outcome(call(c));
      await vi.waitFor(() => expect(asked).toBe(2));
      c.setAuth(() => jwt("ana", EXP, 2));
      give(jwt("ana", EXP, 1));
      expect(await p).not.toBe("sent");
      expect(sent).toHaveLength(1);
      c.close();
    });
  });

  it("an action whose answer is not Ember's: unknown", async () => {
    const { c } = client([() => new Response("<h1>502</h1>", { status: 502 })]);
    await expect(c.action(unsafeRef<"action">("a:b"), {})).rejects.toMatchObject({ code: "bad_response", outcome: "unknown" });
    c.close();
  });

  it("a plugin that cannot read what it returned: it ran, so never rejected", async () => {
    for (const thrown of [new Error("decode"), Object.freeze(new Error("frozen"))]) {
      const { c } = client([json({ ok: true, value: 1 })], {
        plugins: [composePlugins({ name: "p", result: () => { throw thrown; } })],
      });
      const e = (await mutateOverHttp(c, send, {}).catch((x: unknown) => x)) as { outcome?: string };
      expect(e).toBe(thrown);
      expect(e.outcome).toBe(Object.isFrozen(thrown) ? undefined : "unknown");
      c.close();
    }
  });
});

describe("a client with no WebSocket", () => {
  it("`client.mutation` rejects at once, names mutateOverHttp, and stores nothing to be sent later", async () => {
    const put: unknown[] = [];
    const storage = new (class extends MemoryPendingStorage {
      override put(r: PendingMutationRecord) {
        put.push(r);
        return super.put(r);
      }
    })();
    const { c, sent } = client([], { storage });
    const e = await c.mutation(send, { channel: "a", body: "hi" }, { optimisticUpdate: () => { throw new Error("ran"); } }).catch((x: unknown) => x as EmberError);
    expect(e).toMatchObject({ code: "no_websocket", outcome: "rejected" });
    expect((e as EmberError).message).toContain("mutateOverHttp");
    expect([put, sent, c.connectionState().pendingMutations]).toEqual([[], [], 0]);
    c.close();
  });
});

describe("connectionState", () => {
  it("counts the actions under way, over HTTP and before any socket, and says whether one was ever open", async () => {
    const answers: Array<(r: Response) => void> = [];
    const server = messagesServer();
    const c = makeClient(server, { fetch: (() => new Promise<Response>((r) => answers.push(r))) as never });
    const seen: number[] = [];
    c.onConnectionStateChange(() => seen.push(c.connectionState().pendingActions));
    const act = unsafeRef<"action">("files:make");
    const both = [c.action(act, {}), c.action(act, {}).catch(() => "failed")];
    expect(c.connectionState()).toMatchObject({ pendingActions: 2, pendingMutations: 0, hasEverConnected: false });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0]!(json({ ok: true, value: 1 })());
    answers[1]!(json(refusal("nope"), 400)());
    expect(await Promise.all(both)).toEqual([1, "failed"]);
    expect(seen).toEqual([1, 2, 1, 0]);
    c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
    await vi.waitFor(() => expect(c.connectionState()).toMatchObject({ connected: true, hasEverConnected: true }));
    server.refuseConnections = 1_000;
    server.dropAll();
    await vi.waitFor(() => expect(c.connectionState().connected).toBe(false));
    // Lost, and not "still loading".
    expect(c.connectionState().hasEverConnected).toBe(true);
    c.close();
  });
});
