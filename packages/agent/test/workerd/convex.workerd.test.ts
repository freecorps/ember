/** An `Agent` of `/convex` in workerd: a mutation schedules its action, and the AI SDK's own loop runs in the Worker. */
import { SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";

const call = async (kind: "query" | "mutation" | "action", fn: string, args: unknown) => {
  const res = await SELF.fetch(`http://ember/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard: "global:main" }) });
  const body = (await res.json()) as { ok: boolean; value?: any };
  if (!body.ok) throw new Error(`${kind} ${fn}: ${JSON.stringify(body)}`);
  return body.value;
};

it("a scheduled streamText with a tool saves its steps, and gives them again", async () => {
  const ids = await call("mutation", "convex:send", { prompt: "where is A-1?" });
  const list = async () => (await call("query", "convex:list", { threadId: ids.threadId, paginationOpts: { numItems: 20, cursor: null } })).page;
  const shown = [
    { role: "user", text: "where is A-1?", status: "success" },
    { role: "assistant", text: "It is on its way.", status: "success", agentName: "bot", userId: "ana", parts: [{ type: "step-start" }, { type: "tool-lookup", state: "output-available", output: "A-1: shipped" }, { type: "text" }] },
  ];
  await vi.waitFor(async () => expect(await list()).toMatchObject(shown), { timeout: 15_000, interval: 100 });
  expect(await call("action", "convex:again", ids)).toBe("It is on its way.");
  expect(await list()).toMatchObject(shown);
});
