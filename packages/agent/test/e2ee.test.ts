// zeroAccessHistory (PR 8, docs/design/e2ee.md §9.2 `agent`): when a turn finishes, its messages are sealed to the
// thread's public key and their text and parts leave the rows; the model still got the prompt (in transit); a client
// with the private key opens them ("zero-access" provenance); later turns get no context from sealed messages.
import { defineApp, defineSchema, mutationGeneric, paginationOptsValidator, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import { describe, expect, test } from "vitest";
import { Agent, agent, mockModel, vStreamArgs, type AgentModel, type ModelMessage } from "../src/index.ts";
import { openAgentMessage, zeroAccessHistory } from "../src/e2ee.ts";
import { anyComponents } from "@freecorps/ember-server";
import { harness } from "./harness.ts";

const keys = generateHpkeKeyPair(HPKE_CLASSIC);
const seen: ModelMessage[][] = [];
let scripted: AgentModel = mockModel([{ text: "O saldo da conta 4417 e R$ 9.300" }]);
const model: AgentModel = {
  provider: "mock",
  modelId: "mock",
  stream: (r) => {
    seen.push(r.messages);
    return scripted.stream(r);
  },
};
const assistant = new Agent(anyComponents.agent, {
  name: "bank",
  model,
  action: "chat:generate",
  zeroAccessHistory: zeroAccessHistory({ key: (_ctx, t) => (t.threadId ? { scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey } : null) }),
});
const functions = {
  chat: {
    createThread: mutationGeneric({ args: {}, handler: (ctx: any) => assistant.createThread(ctx, { userId: "ana" }) }),
    send: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => assistant.sendMessage(ctx, a) }),
    messages: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx: any, a: any) => assistant.listMessages(ctx, a) }),
    generate: assistant.action(),
  },
};
const page = { numItems: 50, cursor: null };

describe("zeroAccessHistory", () => {
  test("a finished turn is sealed: nothing of it left in the shard, the client opens it", async () => {
    const h = harness({ schema: defineSchema({ tables: {} }), functions, app: defineApp().use(agent) });
    const threadId = h.mutate("chat:createThread", {}) as string;
    h.mutate("chat:send", { threadId, text: "Qual o saldo da conta 4417?" });
    await h.tick();
    // The model got the prompt in transit.
    expect(JSON.stringify(seen.at(-1))).toContain("conta 4417");
    const msgs = (h.query("chat:messages", { threadId, paginationOpts: page }) as { page: any[] }).page;
    expect(msgs).toHaveLength(2);
    for (const m of msgs) {
      expect(m).toMatchObject({ text: "", parts: [], zeroAccess: true, status: "success" });
      expect(m.sealed).toMatchObject({ __e2ee: 1, scope: "user:ana", wkm: "hpke-x25519" });
    }
    // Nothing of it in any table of the shard (rows, deltas, FTS).
    const all = JSON.stringify(h.sql(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r: any) => h.sql(`SELECT * FROM "${r.name}"`)), (_k, x) => (x instanceof Uint8Array ? new TextDecoder().decode(x) : typeof x === "bigint" ? String(x) : x));
    expect(all).not.toContain("4417");
    expect(all).not.toContain("9.300");
    // The client with the private key reads the history back.
    const key = { wkm: "hpke-x25519" as const, secretKey: keys.secretKey };
    const opened = await Promise.all(msgs.map((m) => openAgentMessage(m, { key, scope: "user:ana", shard: "global:main" })));
    expect(opened.map((o) => [o.role, o.text, o.provenance]).sort()).toEqual([["assistant", "O saldo da conta 4417 e R$ 9.300", "zero-access"], ["user", "Qual o saldo da conta 4417?", "zero-access"]].sort());
    // Another scope than the client's own, or the envelope under another message: refused.
    await expect(openAgentMessage(msgs[0], { key, scope: "user:bia", shard: "global:main" })).rejects.toMatchObject({ code: "E2eeInvalidEnvelope" });
    await expect(openAgentMessage({ ...msgs[0], _id: msgs[1]._id }, { key, scope: "user:ana", shard: "global:main" })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
  });

  test("the next turn gets no context from sealed messages (the server cannot read them)", async () => {
    const h = harness({ schema: defineSchema({ tables: {} }), functions, app: defineApp().use(agent) });
    const threadId = h.mutate("chat:createThread", {}) as string;
    h.mutate("chat:send", { threadId, text: "primeira pergunta sigilosa" });
    await h.tick();
    scripted = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "segunda" });
    await h.tick();
    const ctx = JSON.stringify(seen.at(-1));
    expect(ctx).toContain("segunda");
    expect(ctx).not.toContain("sigilosa");
  });
});

// Security review of PR 8 (B1, S1, N2): a retry, an abort outside a run, a run whose seal failed and a change between
// `turnToSeal` and `sealTurn` never leave a finished message in clear, nor a stale seal labelled zero-access.
describe("zeroAccessHistory: nothing finished stays in clear", () => {
  let next: AgentModel = mockModel([{ text: "ok" }]);
  let keyFails = false;
  const swapped: AgentModel = { provider: "mock", modelId: "mock", stream: (r) => (seen.push(r.messages), next.stream(r)) };
  const bank = new Agent(anyComponents.agent, {
    name: "bank",
    model: swapped,
    action: "chat:generate",
    retry: false,
    zeroAccessHistory: zeroAccessHistory({
      key: () => {
        if (keyFails) throw new Error("key service down");
        return { scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey };
      },
    }),
  });
  const fns = {
    chat: {
      createThread: mutationGeneric({ args: {}, handler: (ctx: any) => bank.createThread(ctx, { userId: "ana" }) }),
      send: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, a) }),
      retry: mutationGeneric({ args: { messageId: v.string() }, handler: (ctx: any, a: any) => bank.retry(ctx, a.messageId) }),
      save: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
      answer: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, { threadId: a.threadId }) }),
      abort: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.abort(ctx, { threadId: a.threadId }) }),
      messages: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx: any, a: any) => bank.listMessages(ctx, a) }),
      generate: bank.action(),
    },
  };
  const key = { wkm: "hpke-x25519" as const, secretKey: keys.secretKey };
  const open = (m: any) => openAgentMessage(m, { key, scope: "user:ana", shard: "global:main" });
  const dump = (h: ReturnType<typeof harness>) =>
    JSON.stringify(h.sql(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r: any) => h.sql(`SELECT * FROM "${r.name}"`)), (_k, x) => (x instanceof Uint8Array ? new TextDecoder().decode(x) : typeof x === "bigint" ? String(x) : x));
  const list = (h: ReturnType<typeof harness>, threadId: string) => (h.query("chat:messages", { threadId, paginationOpts: page }) as { page: any[] }).page;
  const setup = (o: { beforeMutation?: (name: string, args: unknown) => Promise<void> | undefined } = {}) => {
    keyFails = false;
    const h = harness({ schema: defineSchema({ tables: {} }), functions: fns, app: defineApp().use(agent), ...o });
    return { h, threadId: h.mutate("chat:createThread", {}) as string };
  };

  test("a failed turn: its error is sealed too; retry of a sealed turn is refused (its prompt is not readable here)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "parcial", error: "upstream boom 7731", errorStatus: 400 }]);
    h.mutate("chat:send", { threadId, text: "pergunta" });
    await h.tick();
    const failed = list(h, threadId).find((m) => m.role === "assistant");
    expect(failed).toMatchObject({ status: "failed", zeroAccess: true, text: "" });
    expect(failed.error).toBeUndefined();
    expect(await open(failed)).toMatchObject({ text: "parcial", error: "upstream boom 7731" });
    expect(dump(h)).not.toContain("boom 7731");
    // B1: a retry used to reset the content beside the old seal and leave the new answer in clear, labelled
    // zero-access. Now it is refused: the client opens the prompt and sends it again.
    next = mockModel([{ text: "SEGREDO-RETRY-4417" }]);
    expect(h.mutate("chat:retry", { messageId: failed._id })).toBe(false);
    await h.tick();
    expect(list(h, threadId).find((m) => m._id === failed._id)).toMatchObject({ status: "failed", zeroAccess: true, text: "" });
    expect(dump(h)).not.toContain("SEGREDO-RETRY-4417");
  });

  test("a retry of a turn left in clear is sealed when it ends, and no stale seal is reported", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "parcial", error: "e", errorStatus: 400 }]);
    keyFails = true;
    h.mutate("chat:send", { threadId, text: "pergunta 3391" });
    await expect(h.tick()).rejects.toThrow("key service down");
    const failed = list(h, threadId).find((m) => m.role === "assistant");
    expect(failed.zeroAccess).toBeUndefined();
    keyFails = false;
    next = mockModel([{ text: "SEGREDO-RETRY-4417" }]);
    expect(h.mutate("chat:retry", { messageId: failed._id })).toBe(true);
    await h.tick();
    // The retry got the prompt (it was still in clear) and its answer is sealed with the rest of the turn.
    expect(JSON.stringify(seen.at(-1))).toContain("pergunta 3391");
    const retried = list(h, threadId).find((m) => m._id === failed._id);
    expect(retried).toMatchObject({ status: "success", zeroAccess: true, text: "" });
    expect((await open(retried)).text).toBe("SEGREDO-RETRY-4417");
    const all = dump(h);
    expect(all).not.toContain("SEGREDO-RETRY-4417");
    expect(all).not.toContain("3391");
  });

  test("a saved prompt not answered yet is not sealed by another turn's run (save, then generate)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "turno A 1111" });
    h.mutate("chat:save", { threadId, text: "salvo B 5555" });
    await h.tick(); // A's run seals the thread, but not B (the last turn, unanswered)
    h.mutate("chat:answer", { threadId });
    await h.tick();
    expect(JSON.stringify(seen.at(-1))).toContain("salvo B 5555");
    expect(list(h, threadId).every((m) => m.zeroAccess === true)).toBe(true);
    expect(dump(h)).not.toContain("5555");
  });

  test("a run never seals the prompt of a turn still pending (its step would answer nothing)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "turno A 1111" });
    h.mutate("chat:send", { threadId, text: "turno B 2222" });
    await h.tick();
    // B ran after A's run sealed the thread: it still saw its own prompt.
    expect(JSON.stringify(seen.at(-1))).toContain("turno B 2222");
    expect(list(h, threadId).every((m) => m.zeroAccess === true)).toBe(true);
    expect(dump(h)).not.toContain("2222");
  });

  test("an abort before the run started still seals the turn", async () => {
    const { h, threadId } = setup();
    h.mutate("chat:send", { threadId, text: "abortada 5512" });
    expect(h.mutate("chat:abort", { threadId })).toBe(1);
    await h.tick();
    const msgs = list(h, threadId);
    expect(msgs.map((m) => [m.role, m.status, m.zeroAccess])).toEqual([["assistant", "aborted", true], ["user", "success", true]]);
    expect(dump(h)).not.toContain("5512");
  });

  test("a turn whose seal failed is sealed by the next run of the thread (any turn, not only its own)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "primeira resposta 8812" }]);
    keyFails = true;
    h.mutate("chat:send", { threadId, text: "primeira pergunta 8811" });
    // The generation succeeded: the seal's own error is the action's.
    await expect(h.tick()).rejects.toThrow("key service down");
    expect(dump(h)).toContain("8812");
    keyFails = false;
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "segunda" });
    await h.tick();
    const msgs = list(h, threadId);
    expect(msgs).toHaveLength(4);
    expect(msgs.every((m) => m.zeroAccess === true && m.text === "")).toBe(true);
    const all = dump(h);
    expect(all).not.toContain("8811");
    expect(all).not.toContain("8812");
  });

  test("a seal that fails after a failed generation never replaces the generation's error", async () => {
    let boom = false;
    const { h, threadId } = setup({ beforeMutation: (name) => (boom && name === "@agent/lib:finishStep" ? Promise.reject(new Error("finishStep rpc lost")) : undefined) });
    next = mockModel([{ text: "x" }]);
    keyFails = true;
    // A first turn left in clear (its seal failed): the next run has something to seal.
    h.mutate("chat:send", { threadId, text: "q1" });
    await expect(h.tick()).rejects.toThrow("key service down");
    boom = true;
    h.mutate("chat:send", { threadId, text: "q2" });
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      await expect(h.tick()).rejects.toThrow("finishStep rpc lost");
    } finally {
      console.error = log;
      boom = false;
    }
    expect(errors.join("\n")).toContain("key service down");
  });

  test("sealTurn skips a message whose content changed after turnToSeal (same text and part count)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ reasoning: "raciocinio A", error: "e", errorStatus: 400 }]);
    keyFails = true;
    h.mutate("chat:send", { threadId, text: "q" });
    await expect(h.tick()).rejects.toThrow("key service down");
    const failed = list(h, threadId).find((m) => m.role === "assistant");
    expect(failed).toMatchObject({ status: "failed", text: "", parts: [{ type: "reasoning", text: "raciocinio A" }] });
    const snap = h.query("@agent/lib:turnToSeal", { messageId: failed._id }) as { messages: Array<{ _id: string; hash: string }> };
    const old = snap.messages.find((m) => m._id === failed._id)!;
    // A retry finishes with other content of the same shape (text "", one reasoning part) before the seal lands.
    next = mockModel([{ reasoning: "raciocinio B", error: "e", errorStatus: 400 }]);
    h.mutate("chat:retry", { messageId: failed._id });
    await expect(h.tick()).rejects.toThrow("key service down");
    expect(list(h, threadId).find((m) => m._id === failed._id).parts).toEqual([{ type: "reasoning", text: "raciocinio B" }]);
    const staleSeal = await sealToPublicKey({ doc: { shard: "global:main", table: "agent$messages", docId: failed._id }, scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey, fields: { role: "assistant", parts: [{ type: "reasoning", text: "raciocinio A" }], text: "" }, files: [] });
    expect(h.mutate("@agent/lib:sealTurn", { items: [{ id: old._id, hash: old.hash, sealed: staleSeal }] })).toBe(0);
    expect(list(h, threadId).find((m) => m._id === failed._id)).toMatchObject({ parts: [{ type: "reasoning", text: "raciocinio B" }] });
  });
});
