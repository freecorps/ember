// `syncValue` (server sync-value.ts) where the runtime runs app code: an action, an HTTP action, a queue consumer and an
// email() handler in which a Promise of their ctx was refused end with the error, although the app ignored it.
import { createExecutionContext, createMessageBatch, env, getQueueResult, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAlarm } from "./alarms.ts";
import { api, shardStub } from "./helpers.ts";
import worker from "./worker.ts";

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => void (log = vi.spyOn(console, "error").mockImplementation(() => {})));
afterEach(() => vi.restoreAllMocks());
const logged = () => log.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith("ember: AsyncHandler: syncValue()")).length;

it("an action and an HTTP action fail; a query with the same helper answers", async () => {
  const res = await SELF.fetch("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "hooks:who", args: {}, shard: "sync:a" }) });
  expect(await res.json()).toMatchObject({ ok: false, error: { code: "AsyncHandler" } });
  const http = await SELF.fetch("http://ember/gate");
  expect(http.status).toBeGreaterThanOrEqual(500);
  expect(await http.text()).not.toContain("secret");
  expect(logged()).toBe(2);
  expect((await api("query", { fn: "hooks:whoQuery", args: {}, shard: "sync:a" })).body.value).toBe("denied");
});

const act = async (fn: string, args: object = {}, token?: string) =>
  (await (await SELF.fetch("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ fn, args, shard: "sync:a" }) })).json()) as { ok: boolean; value?: unknown; error?: { code: string } };

it("a Promise that no ctx made: the action that runs fails, whatever its own code does with the error", async () => {
  for (const how of ["try", "catch", "settled", "timer", "stream"]) {
    expect(await act("hooks:remote", { how }), how).toMatchObject({ ok: false, error: { code: "AsyncHandler" } });
    const http = await SELF.fetch(`http://ember/gate/remote?how=${how}`);
    expect(http.status, how).toBeGreaterThanOrEqual(500);
    expect(await http.text(), how).not.toContain("secret");
  }
});

it("a converted helper in a record, given a Promise the app made: the action fails for everyone, and writes nothing", async () => {
  const asked = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new Response(null, { status: String(url).endsWith("/open") ? 200 : 403 }));
  for (const how of ["fetch", "viewer", "catch"])
    for (const token of [undefined, "good:ana"])
      for (const id of ["open", "closed"]) expect(await act("hooks:record", { how, id }, token), `${how}, ${token}, ${id}`).toMatchObject({ ok: false, error: { code: "AsyncHandler" } });
  expect(asked).toHaveBeenCalledTimes(8);
  expect((await api("query", { fn: "messages:list", args: { channel: "record" }, shard: "sync:a" })).body.value).toEqual([]);
});

it("of actions that run at once, only the one that was refused fails", async () => {
  const hows = ["none", "try", "none", "timer", "none", "settled"];
  const out = await Promise.all(hows.map((how) => act("hooks:remote", { how })));
  expect(out.map((r) => r.value ?? r.error?.code)).toEqual(["open", "AsyncHandler", "open", "AsyncHandler", "open", "AsyncHandler"]);
});

it("an action whose ctx.runAction or ctx.runMutation was refused gets the error, and is not refused itself", async () => {
  expect(await act("hooks:calls")).toMatchObject({ ok: true, value: ["AsyncHandler", "AsyncHandler"] });
});

it("an action that ignores the refusal and goes on: no call on its ctx does anything", async () => {
  const written = async (shard: string) => (await api("query", { fn: "messages:list", args: { channel: "sync" }, shard })).body.value;
  const jobs = async () => (await shardStub("sync:a").inspect()).jobs;
  expect(await act("hooks:goesOn", { refused: true })).toMatchObject({ ok: false, error: { code: "AsyncHandler" } });
  expect([await written("sync:a"), await written("sync:other"), await jobs()]).toEqual([[], [], []]);
  expect(await act("hooks:goesOn", { refused: false })).toEqual(expect.objectContaining({ ok: true, value: ["fulfilled", "fulfilled", "fulfilled"] }));
  expect(await written("sync:other")).toHaveLength(1);
  expect(await written("sync:a")).not.toEqual([]);
});

it("ctx.env is the same object in every action", async () => {
  for (const n of [1, 2, 3]) expect(await act("hooks:env")).toMatchObject({ ok: true, value: n });
});

it("an action that its own shard runs is not refused for what a mutation it called does after it failed", async () => {
  const stub = shardStub("sync:local");
  await stub.enqueueJob("sync:local", { fn: "hooks:local", args: {}, kind: "action" });
  await vi.waitFor(async () => {
    await runAlarm(stub);
    expect((await stub.inspect()).jobs).toEqual([]);
  }, 5000);
  expect(logged()).toBe(1);
  expect((await api("query", { fn: "messages:list", args: { channel: "local" }, shard: "sync:local" })).body.value).toHaveLength(1);
});

it("what runs after the handler returned (the stream of its Response) only throws there", async () => {
  const res = await SELF.fetch("http://ember/gate/stream");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("secret");
  expect(logged()).toBe(1);
});

it("a component's queue handler: the batch is retried", async () => {
  const batch = createMessageBatch("ember-test-test-hooks-events", [{ id: "s1", timestamp: new Date(), attempts: 1, body: { key: "s", sync: true } }]);
  const ctx = createExecutionContext();
  await worker.queue(batch as never, env as never, ctx);
  expect((await getQueueResult(batch, ctx)).retryBatch.retry).toBe(true);
  expect(logged()).toBe(1);
  const other = createMessageBatch("ember-test-test-hooks-events", [{ id: "s2", timestamp: new Date(), attempts: 1, body: { key: "s", remote: "settled" } }]);
  await worker.queue(other as never, env as never, ctx);
  expect((await getQueueResult(other, ctx)).retryBatch.retry).toBe(true);
});

it("a component's email() handler: the message is not accepted", async () => {
  for (const to of ["sync@hooks.test", "remote@hooks.test"]) {
    const msg = { from: "a@example.com", to, headers: new Headers(), raw: new Response("x").body!, rawSize: 1, setReject: () => {} };
    await expect(worker.email(msg as never, env as never, createExecutionContext()), to).rejects.toMatchObject({ code: "AsyncHandler" });
  }
});
