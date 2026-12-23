// `syncValue` (server sync-value.ts) where the runtime runs app code: an action, an HTTP action, a queue consumer and an
// email() handler in which a Promise of their ctx was refused end with the error, although the app ignored it.
import { createExecutionContext, createMessageBatch, env, getQueueResult, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "./helpers.ts";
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

it("a component's queue handler: the batch is retried", async () => {
  const batch = createMessageBatch("ember-test-test-hooks-events", [{ id: "s1", timestamp: new Date(), attempts: 1, body: { key: "s", sync: true } }]);
  const ctx = createExecutionContext();
  await worker.queue(batch as never, env as never, ctx);
  expect((await getQueueResult(batch, ctx)).retryBatch.retry).toBe(true);
  expect(logged()).toBe(1);
});

it("a component's email() handler: the message is not accepted", async () => {
  const msg = { from: "a@example.com", to: "sync@hooks.test", headers: new Headers(), raw: new Response("x").body!, rawSize: 1, setReject: () => {} };
  await expect(worker.email(msg as never, env as never, createExecutionContext())).rejects.toMatchObject({ code: "AsyncHandler" });
});
