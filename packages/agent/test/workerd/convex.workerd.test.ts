/**
 * An `Agent` of `/convex` in workerd: a mutation schedules its action, and the AI SDK's own loop runs in the Worker. With
 * `saveStreamDeltas`, a WebSocket client asks what the hooks ask and shows the reply from the patches.
 */
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { applyRowDiff, applyValueDiff } from "@freecorps/ember-values";
import { expect, it, vi } from "vitest";
import { advance, cursorsOf, mergeUIMessages, nothingLive, shownOf } from "../../src/convex/live.ts";
import { STORY } from "./convex.ts";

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

/** What the hooks ask over one connection: the messages, the streams, and the deltas from the cursors they have. */
async function follow(threadId: string) {
  let ws!: WebSocket;
  let qid = 0;
  let asked = "";
  let state = nothingLive("k");
  const args = { threadId, paginationOpts: { numItems: 20, cursor: null } };
  const at = { page: 0, list: 0, deltas: 0 };
  let values = new Map<number, any>();
  const shown: Array<{ text: string; status: string }> = [];
  const bytes: number[] = [];
  const send = (m: object) => ws.send(JSON.stringify(m));
  const sub = (streamArgs?: object) => (send({ t: "sub", qid: ++qid, fn: "convex:list", args: { ...args, ...(streamArgs ? { paginationOpts: { numItems: 0, cursor: null }, streamArgs } : {}) } }), qid);
  const show = () => {
    const rows = values.get(at.page)?.page;
    if (!rows) return;
    state = advance(state, { listed: values.get(at.list)?.streams.messages, answer: values.get(at.deltas)?.streams, rows, at: Date.now() });
    const cursors = cursorsOf(state);
    if (cursors.length && JSON.stringify(cursors) !== asked) {
      asked = JSON.stringify(cursors);
      if (at.deltas) send({ t: "unsub", qid: at.deltas });
      at.deltas = sub({ kind: "deltas", cursors });
    }
    const ui = mergeUIMessages(threadId, rows, shownOf(state, {}));
    expect(ui.length).toBeLessThanOrEqual(2);
    if (ui[1]) shown.push({ text: ui[1].text, status: ui[1].status });
  };
  const connect = async () => {
    ws = (await SELF.fetch("http://ember/ws?shard=global%3Amain", { headers: { Upgrade: "websocket" } })).webSocket!;
    ws.accept();
    const ready = new Promise<void>((done) => {
      ws.addEventListener("message", ({ data }) => {
        const m = JSON.parse(String(data));
        if (m.t === "ready") return done();
        if (m.t === "err") throw new Error(String(data));
        if (m.t === "snap") values.set(m.qid, m.value);
        else if (m.t === "patch") {
          for (const ch of m.changes) values.set(ch.qid, ch.vdiff ? applyValueDiff(values.get(ch.qid), ch.vdiff) : ch.diff ? applyRowDiff(values.get(ch.qid), ch.diff) : ch.value);
          if (m.changes.length === 1 && m.changes[0].qid === at.deltas) bytes.push(String(data).length);
        } else return;
        show();
      });
    });
    send({ t: "hello", clientId: crypto.randomUUID(), protocol: 1, features: ["rowdiff", "vdiff"] });
    await ready;
    values = new Map();
    at.deltas = 0;
    at.page = sub();
    at.list = sub({ kind: "list", startOrder: 0 });
    // As a client that comes back: with the cursors it had.
    if (asked) at.deltas = sub({ kind: "deltas", cursors: JSON.parse(asked) });
  };
  await connect();
  return { shown, bytes, connect, close: () => ws.close(), last: () => shown.at(-1) };
}
const grows = (shown: Array<{ text: string }>) => shown.every((x, i) => !i || x.text.startsWith(shown[i - 1]!.text));

it("a client sees the reply grow over its socket, across a reconnect, and never shorter, twice or gone", async () => {
  const threadId = await call("mutation", "convex:tell", {});
  const c = await follow(threadId);
  const texts = () => new Set(c.shown.map((x) => x.text)).size;
  await vi.waitFor(() => expect(texts()).toBeGreaterThan(6), { timeout: 10_000, interval: 10 });
  c.close();
  await new Promise((r) => setTimeout(r, 150));
  await c.connect();
  await vi.waitFor(() => expect(c.last()).toEqual({ text: STORY, status: "success" }), { timeout: 15_000, interval: 20 });
  expect(grows(c.shown)).toBe(true);
  expect(texts()).toBeGreaterThan(12);
  expect(c.shown.map((x) => x.status).filter((x, i, all) => x !== all[i - 1])).toEqual(expect.arrayContaining(["streaming", "success"]));
  const mean = c.bytes.reduce((a, b) => a + b, 0) / c.bytes.length;
  console.log(`convex workerd: ${c.bytes.length} delta patch frames, mean ${mean.toFixed(0)} B, max ${Math.max(...c.bytes)} B`);
  expect(mean).toBeLessThan(500);
  c.close();
});

it("a reply stopped from another request keeps what the client saw", async () => {
  const threadId = await call("mutation", "convex:tell", {});
  const c = await follow(threadId);
  await vi.waitFor(() => expect(c.last()?.text.length).toBeGreaterThan(60), { timeout: 10_000, interval: 10 });
  expect(await call("mutation", "convex:stop", { threadId })).toBe(true);
  await vi.waitFor(() => expect(c.last()?.status).toBe("failed"), { timeout: 5000, interval: 10 });
  const { text } = c.last()!;
  expect(grows(c.shown)).toBe(true);
  expect(STORY.startsWith(text) && text.length < STORY.length).toBe(true);
  await new Promise((r) => setTimeout(r, 300));
  expect(c.last()).toEqual({ text, status: "failed" });
  expect(await call("mutation", "convex:stop", { threadId })).toBe(false);
  c.close();
});

it.each([
  [true, "A-1;", { state: "output-available", output: "A-1 cancelled" }],
  [false, "", { state: "output-denied", approval: { approved: false, reason: "not that one" } }],
])("a request survives the shard's restart, and its answer (approved: %s) goes on once", async (approved, cancelled, shown) => {
  const threadId = await call("mutation", "convex:ask", {});
  const parts = async () => (await call("query", "convex:list", { threadId, paginationOpts: { numItems: 20, cursor: null } })).page.flatMap((m: { parts: unknown[] }) => m.parts) as Array<{ type: string; state?: string; approval?: { id: string }; text?: string }>;
  const tool = async () => (await parts()).find((p) => p.type === "tool-cancel");
  await vi.waitFor(async () => expect(await tool()).toMatchObject({ state: "approval-requested" }), { timeout: 15_000, interval: 50 });

  const shard = env.SHARD.get(env.SHARD.idFromName("global:main")) as never;
  await runInDurableObject(shard, (instance: unknown) => void ((instance as { before?: boolean }).before = true));
  await evictDurableObject(shard);
  expect(await runInDurableObject(shard, (instance: unknown) => (instance as { before?: boolean }).before)).toBeUndefined();

  const asked = await tool();
  expect(asked).toMatchObject({ state: "approval-requested", input: { id: "A-1" } });
  expect(await call("query", "convex:cancelled", { threadId })).toBe("");
  const answer = { threadId, approvalId: asked!.approval!.id, approved };
  const promptMessageId = await call("mutation", "convex:answer", answer);
  await vi.waitFor(async () => expect((await parts()).at(-1)).toMatchObject({ type: "text", text: "All right." }), { timeout: 15_000, interval: 50 });
  expect(await tool()).toMatchObject(shown);
  expect(await call("query", "convex:cancelled", { threadId })).toBe(cancelled);

  await expect(call("mutation", "convex:answer", answer)).rejects.toThrow(/already handled/);
  await evictDurableObject(shard);
  expect(await call("action", "convex:carefulAgain", { threadId, promptMessageId })).toBe("All right.");
  expect(await call("query", "convex:cancelled", { threadId })).toBe(cancelled);
});

it("results of approved calls that do not fit together, or not at all, are not lost with the others", async () => {
  expect(await call("action", "convex:large", {})).toEqual({ text: "Read.", results: [1_200_000, 1_200_000, "This approved call ran, and its result was too large to be saved. It is not run again."] });
});
