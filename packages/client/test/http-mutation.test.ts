// `mutateOverHttp`: one `POST /api/mutation`, sent once. What the caller learns when the answer is lost, and the only case
// it is sent again: a token refused before anything ran.
import { describe, expect, it } from "vitest";
import { v } from "@freecorps/ember-values";
import { composePlugins, EmberClient, mutateOverHttp, unsafeRef, type EmberClientOptions } from "../src/index.ts";
import { makeClient, messagesServer, SHARD } from "./helpers.ts";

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

  it("the function's own error: rejected, nothing was written", async () => {
    const server = messagesServer();
    const c = makeClient(server);
    await expect(mutateOverHttp(c, send, { channel: "a", body: "fail" })).rejects.toMatchObject({ code: "invalid_body", outcome: "rejected" });
    expect(server.rows(SHARD, "messages")).toHaveLength(0);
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
  ])("%s: it is sent once, and its outcome is unknown", async (_, answer, code) => {
    const { c, sent } = client([answer, json({ ok: true, value: "twice" })], { auth: () => "t" });
    await expect(mutateOverHttp(c, send, { channel: "a", body: "x" })).rejects.toMatchObject({ code, outcome: "unknown" });
    expect(sent).toHaveLength(1);
    c.close();
  });

  it.each<[string, () => Response, string]>([
    ["too many requests", json(refusal("rate_limited"), 429), "rate_limited"],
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
});
