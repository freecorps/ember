// zeroAccessHistory (PR 8, docs/design/e2ee.md §9.2 `agent`): when a turn finishes, its messages are sealed to the
// thread's public key and their text and parts leave the rows; the model still got the prompt (in transit); a client
// with the private key opens them ("zero-access" provenance); later turns get no context from sealed messages.
import { defineApp, defineSchema, mutationGeneric, paginationOptsValidator, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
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
