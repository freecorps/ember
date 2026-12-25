// zeroAccessHistory (PR 8, docs/design/e2ee.md §9.2 `agent`): when a turn finishes, its messages are sealed to the
// thread's public key and their text and parts leave the rows; the model still got the prompt (in transit); a client
// with the private key opens them ("zero-access" provenance); later turns get no context from sealed messages.
import { actionGeneric, defineApp, defineSchema, mutationGeneric, paginationOptsValidator, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import { describe, expect, test, vi } from "vitest";
import { Agent, agent, mockModel, NO_SEAL_KEY, tool, vStreamArgs, type AgentModel, type ModelMessage, type ZeroAccessKeyAnswer, type ZeroAccessSealError } from "../src/index.ts";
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
    expect(all).not.toContain("conta 4417");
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

// #638: what `key` may answer. Anything else is an error of the app, never read as "this thread is in clear".
describe("zeroAccessHistory: the answer of `key`", () => {
  const good = { scope: "user:ana", epoch: 1, wkm: "hpke-x25519" as const, publicKey: keys.publicKey };
  let answer: () => unknown = () => good;
  const reports: ZeroAccessSealError[] = [];
  let calls = 0;
  const make = (action: string, requireSealed?: boolean) => {
    const a = new Agent(anyComponents.agent, {
      name: action,
      model: { provider: "mock", modelId: "mock", stream: (r) => (calls++, mockModel([{ text: "resposta 5521" }]).stream(r)) },
      action,
      retry: false,
      zeroAccessHistory: zeroAccessHistory({
        key: (ctx: any, t) => (action.endsWith("Asked") ? ctx.runQuery("chat:keyOf", { threadId: t.threadId }) : answer()) as ZeroAccessKeyAnswer,
        ...(requireSealed ? { requireSealed } : {}),
        onSealError: (e) => void reports.push(e),
      }),
    });
    return { a, send: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, x: any) => a.sendMessage(ctx, { threadId: x.threadId, text: "pergunta 5521" }) }) };
  };
  const plain = make("chat:generate");
  const strict = make("chat:generateStrict", true);
  const strictAsked = make("chat:generateStrictAsked", true);
  const run = async (which: "send" | "sendStrict" | "sendStrictAsked", given: () => unknown) => {
    answer = given;
    reports.length = 0;
    calls = 0;
    const h = harness({
      schema: defineSchema({ tables: {} }),
      functions: {
        chat: {
          createThread: mutationGeneric({ args: {}, handler: (ctx: any) => plain.a.createThread(ctx, {}) }),
          send: plain.send,
          sendStrict: strict.send,
          sendStrictAsked: strictAsked.send,
          generate: plain.a.action(),
          generateStrict: strict.a.action(),
          generateStrictAsked: strictAsked.a.action(),
          again: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, x: any) => plain.a.sendMessage(ctx, { threadId: x.threadId }) }),
          save: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, x: any) => plain.a.saveMessage(ctx, { threadId: x.threadId, text: "outra" }) }),
          retry: mutationGeneric({ args: { messageId: v.string() }, handler: (ctx: any, a: any) => plain.a.retry(ctx, a.messageId) }),
          abort: mutationGeneric({ args: { threadId: v.optional(v.string()), messageId: v.optional(v.string()) }, handler: (ctx: any, x: any) => strict.a.abort(ctx, x) }),
          keyOf: queryGeneric({ args: { threadId: v.string() }, handler: () => answer() }),
          list: queryGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => plain.a.listMessages(ctx, { threadId: a.threadId, paginationOpts: page }) }),
        },
      },
      app: defineApp().use(agent),
      jobStates: true,
    });
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const threadId = h.mutate("chat:createThread", {}) as string;
    h.mutate(`chat:${which}`, { threadId });
    const error = await h.tick().then(() => undefined, (e: Error) => e);
    const said = logs.mock.calls.map((c) => c.join(" "));
    const warns = warnings.mock.calls.map((c) => c.join(" "));
    logs.mockRestore();
    warnings.mockRestore();
    const list = () => (h.query("chat:list", { threadId }) as { page: any[] }).page;
    return { h, threadId, said, warns, error, list, reply: () => list().find((m) => m.role === "assistant") };
  };
  test.each<[string, "send" | "sendStrict" | "sendStrictAsked", () => unknown, string]>([
    ["nothing", "send", () => undefined, "returned nothing"],
    ["`{ sealed: true }`", "send", () => ({ sealed: true }), "something else than `false`"],
    ["an empty object", "send", () => ({}), "no key"],
    ["a key without its epoch", "send", () => ({ ...good, epoch: undefined }), "no key"],
    ["a key as text", "send", () => ({ ...good, publicKey: "abc" }), "no key"],
    ["`false`", "send", () => false, "answered no object"],
    ["an empty text", "send", () => "", "answered no object"],
    ["a key's row that says `sealed: false`", "send", () => ({ ...good, sealed: false }), "beside the fields of a key"],
    ["the same with `requireSealed`", "sendStrict", () => ({ ...good, sealed: false }), "beside the fields of a key"],
    ["a key's row that lost its key", "send", () => ({ scope: "user:ana", sealed: false }), "beside the fields of a key"],
    ["a public key of 16 bytes", "send", () => ({ ...good, publicKey: new Uint8Array(16) }), "nothing can be sealed to"],
    ["a public key of the other `wkm`", "send", () => ({ ...good, wkm: "hpke-x25519-mlkem768" }), "nothing can be sealed to"],
    ["a public key that is no point", "send", () => ({ ...good, publicKey: new Uint8Array(32) }), "nothing can be sealed to"],
    ["a scope with U+0000", "send", () => ({ ...good, scope: "user:\u0000" }), "nothing can be sealed to"],
    ["a scope of 300 characters", "send", () => ({ ...good, scope: "u".repeat(300) }), "nothing can be sealed to"],
    ["a throw, with `requireSealed`", "sendStrict", () => (null as unknown as typeof good).scope, "null"],
    ["`null`, with `requireSealed`", "sendStrict", () => null, "requireSealed is set"],
    ["nothing, of a query of the app, with `requireSealed`", "sendStrictAsked", () => undefined, "requireSealed is set"],
  ])("%s: the model is not called, and the message fails", async (_, which, given, what) => {
    const { reply, said, h, error } = await run(which, given);
    expect(calls).toBe(0);
    expect(error?.message).toContain(what);
    expect(reply()).toMatchObject({ status: "failed", error: NO_SEAL_KEY, text: "" });
    expect(reports.map((r) => [r.reason, (r.error as Error).message.includes(what)])).toEqual([["hook", true]]);
    expect(said.join("\n")).toContain("agent: zero-access seal failed");
    expect(JSON.stringify(h.sql(`SELECT * FROM "agent$messages"`), (_k, x) => (x instanceof Uint8Array ? new TextDecoder().decode(x) : typeof x === "bigint" ? String(x) : x))).not.toContain("resposta 5521");
  });
  test("a throw without `requireSealed` stops only the seal", async () => {
    const { reply, error } = await run("send", () => (null as unknown as typeof good).scope);
    expect(reply()).toMatchObject({ status: "success", text: "resposta 5521" });
    expect(error?.message).toContain("null");
    expect(reports.map((r) => r.reason)).toEqual(["hook"]);
  });
  test("`null` in clear is said once in the log, for each agent", async () => {
    const { a } = make("chat:quiet");
    const { a: other } = make("chat:other");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = harness({ schema: defineSchema({ tables: {} }), functions: { chat: { open: mutationGeneric({ args: { other: v.boolean() }, handler: (ctx: any, x: any) => (x.other ? other : a).sendMessage(ctx, { threadId: a.createThread(ctx, {}), text: "oi" }) }), quiet: a.action(), other: other.action() } }, app: defineApp().use(agent) });
    answer = () => null;
    for (const x of [false, false, true]) {
      h.mutate("chat:open", { other: x });
      await h.tick();
    }
    const said = warnings.mock.calls.map((c) => String(c[0]));
    warnings.mockRestore();
    expect(said.map((x) => /of (\S+) answered null .*requireSealed/.exec(x)?.[1])).toEqual(["chat:quiet", "chat:other"]);
  });
  test.each<[string, () => unknown, boolean]>([
    ["`null` at the end is an error", () => null, true],
    ["`{ sealed: false }` at the end is what the app says", () => ({ sealed: false }), false],
  ])("a key at the start of the run: %s", async (_, then, fails) => {
    let asked = 0;
    const { reply, error, warns } = await run("send", () => (asked++ ? then() : good));
    expect(asked).toBe(2);
    expect(reply()).toMatchObject({ status: "success", text: "resposta 5521" });
    expect(reports.map((r) => [r.reason, r.messageIds.includes(reply()._id)])).toEqual(fails ? [["hook", true]] : []);
    expect(error?.message.includes("null when it ended") ?? false).toBe(fails);
    if (!fails) expect(warns).toEqual([]);
  });
  test("two replies to one prompt, and no key: each is reported, though the other still runs", async () => {
    const r = await run("send", () => undefined);
    reports.length = 0;
    // (The second is queued beside the first when that one runs again.)
    r.h.mutate("chat:retry", { messageId: r.reply()._id });
    r.h.mutate("chat:again", { threadId: r.threadId });
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    await r.h.tick().catch(() => {});
    await r.h.tick().catch(() => {});
    logs.mockRestore();
    const replies = r.list().filter((m) => m.role === "assistant");
    expect(replies.map((m) => m.error)).toEqual([NO_SEAL_KEY, NO_SEAL_KEY]);
    expect(reports.flatMap((x) => x.messageIds).sort()).toEqual(replies.map((m) => m._id).sort());
  });
  test.each<[string, "send" | "sendStrict", () => unknown]>([
    ["nothing", "send", () => undefined],
    // The key is there again when the run ends: the turn is not sealed under the user's hands.
    ["a throw that lasted a moment", "sendStrict", (() => { let n = 0; return () => { if (!n++) throw new Error("down"); return good; }; })()],
  ])("%s: a retry runs it once the app is right, and the whole turn is sealed", async (_, which, given) => {
    const r = await run(which, given);
    expect(r.reply()).toMatchObject({ status: "failed", error: NO_SEAL_KEY });
    answer = () => good;
    expect(r.h.mutate("chat:retry", { messageId: r.reply()._id })).toBe(true);
    await r.h.tick();
    expect(calls).toBe(1);
    expect(r.list().map((m) => [m.status, m.zeroAccess, m.text])).toEqual([["success", true, ""], ["success", true, ""]]);
  });
  // The runtime runs an action that threw again after about a second (the harness does not).
  describe("the second attempt of its action", () => {
    const again = async (r: Awaited<ReturnType<typeof run>>, id: string) => {
      const logs = vi.spyOn(console, "error").mockImplementation(() => {});
      const error = await r.h.runAction("chat:generateStrict", { messageId: id }).then(() => undefined, (e: Error) => e);
      logs.mockRestore();
      return error?.message;
    };
    const down = () => {
      throw new Error("down");
    };
    test("the key is there by then: the reply is generated, and the turn sealed", async () => {
      const r = await run("sendStrict", down);
      const { _id } = r.reply();
      answer = () => good;
      expect(await again(r, _id)).toBeUndefined();
      expect(calls).toBe(1);
      expect(r.list().map((m) => [m.status, m.error, m.zeroAccess, m.text])).toEqual([["success", undefined, true, ""], ["success", undefined, true, ""]]);
      // A third one, of a job that was delivered twice, finds it done.
      expect(await again(r, _id)).toBeUndefined();
      expect(calls).toBe(1);
    });
    test("there is still none: it fails as before, in clear, and `retry` runs it", async () => {
      const r = await run("sendStrict", down);
      const { _id } = r.reply();
      expect(await again(r, _id)).toContain("down");
      expect(calls).toBe(0);
      expect(r.list().map((m) => [m.status, m.error, m.zeroAccess])).toEqual([["failed", NO_SEAL_KEY, undefined], ["success", undefined, undefined]]);
      answer = () => good;
      expect(r.h.mutate("chat:retry", { messageId: _id })).toBe(true);
      await r.h.tick();
      expect(r.reply()).toMatchObject({ status: "success", zeroAccess: true });
    });
    test("the thread went on: the old reply stays failed, and is not sealed under the user's hands", async () => {
      const r = await run("sendStrict", down);
      const { _id } = r.reply();
      r.h.mutate("chat:save", { threadId: r.threadId });
      answer = () => good;
      expect(await again(r, _id)).toBeUndefined();
      expect(calls).toBe(0);
      expect(r.list().map((m) => [m.status, m.zeroAccess])).toEqual([["success", undefined], ["failed", undefined], ["success", undefined]]);
      expect(r.h.mutate("chat:retry", { messageId: _id })).toBe(true);
    });
    test.each(["threadId", "messageId"] as const)("`abort({ %s })` before it: nothing is generated, and the turn is sealed", async (by) => {
      const r = await run("sendStrict", down);
      const { _id } = r.reply();
      const job = r.h.sql(`SELECT "job" FROM "agent$messages" WHERE "role" = 'assistant'`)[0]!.job as string;
      r.h.waitJob(job);
      expect(r.h.mutate("chat:abort", { [by]: by === "threadId" ? r.threadId : _id })).toBe(1);
      expect(r.reply()).toMatchObject({ status: "aborted", error: "aborted" });
      answer = () => good;
      expect(await again(r, _id)).toBeUndefined();
      await r.h.tick();
      expect(calls).toBe(0);
      expect(r.list().map((m) => [m.status, m.zeroAccess])).toEqual([["aborted", true], ["success", true]]);
    });
    test("`abort` after the last one: there is nothing to stop, and `retry` runs it", async () => {
      const r = await run("sendStrict", down);
      const { _id } = r.reply();
      expect([{ threadId: r.threadId }, { messageId: _id }].map((x) => r.h.mutate("chat:abort", x))).toEqual([0, 0]);
      expect(r.reply()).toMatchObject({ status: "failed", error: NO_SEAL_KEY });
      expect(r.h.mutate("chat:retry", { messageId: _id })).toBe(true);
    });
    test("a part of the turn is sealed: it stays failed", async () => {
      const r = await run("sendStrict", down);
      const { _id } = r.reply();
      r.h.driver.exec(`UPDATE "agent$messages" SET "sealedAt" = 1 WHERE "role" = 'user'`);
      answer = () => good;
      expect(await again(r, _id)).toBeUndefined();
      expect(calls).toBe(0);
      expect(r.reply()).toMatchObject({ status: "failed", error: NO_SEAL_KEY });
    });
  });
  test.each<[string, "send" | "sendStrict", () => unknown]>([
    ["`{ sealed: false }`", "send", () => ({ sealed: false })],
    ["`{ sealed: false }`, with `requireSealed`", "sendStrict", () => ({ sealed: false })],
    ["`null`", "send", () => null],
  ])("%s: the thread is in clear, with nothing to report", async (_, which, given) => {
    const { reply, said } = await run(which, given);
    expect(reply()).toMatchObject({ status: "success", text: "resposta 5521" });
    expect(reply().zeroAccess).toBeUndefined();
    expect([reports, said]).toEqual([[], []]);
  });
  test("a key seals it, with `requireSealed` too", async () => {
    const { reply } = await run("sendStrict", () => good);
    expect(reply()).toMatchObject({ status: "success", text: "", zeroAccess: true });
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
  // Re-check round 3 (B1): an agent whose turns run hundreds of tool steps (two rows per step).
  const longBank = new Agent(anyComponents.agent, {
    name: "bank",
    model: swapped,
    action: "chat:generateLong",
    retry: false,
    maxSteps: 210,
    tools: { ping: tool({ description: "ping", args: {}, handler: async () => "tool-pong-secret" }) },
    zeroAccessHistory: zeroAccessHistory({
      key: () => {
        if (keyFails) throw new Error("key service down");
        return { scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey };
      },
    }),
  });
  /** A model that calls `ping` for `steps` steps, then answers `text`. */
  const toolLoop = (steps: number, text: string): AgentModel => {
    let i = 0;
    return mockModel([() => (++i <= steps ? { toolCalls: [{ toolName: "ping", args: {} }] } : { text })]);
  };
  const fns = {
    chat: {
      sendLong: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => longBank.sendMessage(ctx, a) }),
      generateLong: longBank.action(),
      createThread: mutationGeneric({ args: {}, handler: (ctx: any) => bank.createThread(ctx, { userId: "ana" }) }),
      send: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, a) }),
      retry: mutationGeneric({ args: { messageId: v.string() }, handler: (ctx: any, a: any) => bank.retry(ctx, a.messageId) }),
      save: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
      saveAs: mutationGeneric({ args: { threadId: v.string(), text: v.string(), role: v.string() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
      bulk: mutationGeneric({
        args: { threadId: v.string(), n: v.number() },
        handler: (ctx: any, a: any) => {
          for (let i = 0; i < a.n; i++) bank.saveMessage(ctx, { threadId: a.threadId, text: `antiga ${i}` });
        },
      }),
      answer: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, { threadId: a.threadId }) }),
      abort: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.abort(ctx, { threadId: a.threadId }) }),
      messages: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx: any, a: any) => bank.listMessages(ctx, a) }),
      generate: bank.action(),
      sealOnly: actionGeneric({ args: { messageId: v.string() }, handler: (ctx: any, a: any) => bank.sealTurn(ctx, a.messageId) }),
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
    // The model failure was recorded (`lib.fail`): the seal after it is best effort, its key error logged (r4733881527).
    const log = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    try {
      await h.tick();
    } finally {
      console.error = log;
    }
    expect(logged.join("\n")).toContain("key service down");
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
    expect(all).not.toContain("pergunta 3391");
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
    expect(dump(h)).not.toContain("salvo B 5555");
  });

  test("a saved assistant-role message not answered yet is not sealed either (CodeRabbit r4733528977)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "turno A 1111" });
    // A saved turn is step 0 whatever its role: only a generation step (step 1 or more) answers it.
    h.mutate("chat:saveAs", { threadId, text: "contexto salvo 4411", role: "assistant" });
    await h.tick(); // A's run seals the thread, not the saved assistant turn (the last one, unanswered)
    h.mutate("chat:answer", { threadId });
    await h.tick();
    expect(JSON.stringify(seen.at(-1))).toContain("contexto salvo 4411");
    expect(list(h, threadId).every((m) => m.zeroAccess === true)).toBe(true);
    expect(dump(h)).not.toContain("contexto salvo 4411");
  });

  test("an error in clear beside a seal is clear content: never labelled zero-access", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "q" });
    await h.tick();
    const answer = list(h, threadId).find((m) => m.role === "assistant");
    expect(answer).toMatchObject({ zeroAccess: true });
    // A row edited beside its seal (no path of the component writes this; a direct write, an old build).
    h.sql(`UPDATE "agent$messages" SET "error" = 'erro em claro 9912' WHERE "_id" = '${answer._id}'`);
    const edited = list(h, threadId).find((m) => m._id === answer._id);
    expect(edited.error).toBe("erro em claro 9912");
    expect(edited.zeroAccess).toBeUndefined();
    expect(edited.sealed).toBeUndefined();
  });

  test("a thread with more finished messages than one transaction can read keeps being sealed (B-new)", async () => {
    const { h, threadId } = setup();
    // 17,000 messages in clear (saved before zeroAccessHistory was on): above the 16,384 documents one query reads.
    for (let i = 0; i < 34; i++) h.mutate("chat:bulk", { threadId, n: 500 });
    next = mockModel([{ text: "RESPOSTA-NOVA-77" }]);
    h.mutate("chat:send", { threadId, text: "PERGUNTA-NOVA-55" });
    // Used to throw TooManyReads in turnToSeal: from then on nothing in the thread was ever sealed.
    await h.tick();
    const all = dump(h);
    // The turn that just ended is sealed first, behind the long history in clear.
    expect(all).not.toContain("RESPOSTA-NOVA-77");
    expect(all).not.toContain("PERGUNTA-NOVA-55");
    // One run seals at most 1,000 (20 batches of 50); the rest over the next runs, none of them re-reading sealed rows.
    const clear = () => Number((h.sql(`SELECT count(*) AS n FROM "agent$messages" WHERE "sealedAt" IS NULL`)[0] as { n: number }).n);
    expect(clear()).toBe(17_000 + 2 - 1000);
    const left = clear();
    const msg = list(h, threadId)[0]._id as string;
    const snap = h.query("@agent/lib:turnToSeal", { messageId: msg }) as { messages: unknown[]; more: boolean };
    expect(snap).toMatchObject({ more: true });
    expect(snap.messages).toHaveLength(50);
    expect(left).toBeGreaterThan(0);
  }, 300_000);

  test("a turn of 400+ rows is sealed, and so is every turn after it (re-check B1, CodeRabbit r4733696649)", async () => {
    const { h, threadId } = setup();
    // 205 tool steps: 1 prompt + 205 × (assistant + tool) + the answer = 412 rows in one turn. `sealTurn` used to
    // re-read the whole turn per item (50 × 412 > 16,384): TooManyDocumentsRead on every run, the thread never sealed.
    next = toolLoop(205, "RESPOSTA-LONGA-6610");
    h.mutate("chat:sendLong", { threadId, text: "PERGUNTA-LONGA-6609" });
    await h.tick(1000);
    const rows = () => Number((h.sql(`SELECT count(*) AS n FROM "agent$messages"`)[0] as { n: number }).n);
    const clear = () => Number((h.sql(`SELECT count(*) AS n FROM "agent$messages" WHERE "sealedAt" IS NULL`)[0] as { n: number }).n);
    expect(rows()).toBeGreaterThan(400);
    for (let i = 0; i < 3; i++) {
      next = mockModel([{ text: `depois ${i} 77${i}1` }]);
      h.mutate("chat:send", { threadId, text: `outra ${i} 77${i}0` });
      await h.tick(); // never throws
    }
    // One run seals 1,000 at most (20 batches of 50): the 412 + 6 rows are sealed by now.
    expect(clear()).toBe(0);
    const all = dump(h);
    // Markers must not be 4-char Base32/Base64 substrings (which collide randomly with ULIDs and sealed ciphertext).
    for (const secret of ["RESPOSTA-LONGA-6610", "PERGUNTA-LONGA-6609", "depois 0 7701", "depois 2 7721", "tool-pong-secret"]) expect(all).not.toContain(secret);
    expect(list(h, threadId).every((m) => m.zeroAccess === true)).toBe(true);
  }, 120_000);

  test("sealTurn reads a fixed number of rows per call, however long the turn (re-check B1)", async () => {
    const { h, threadId } = setup();
    keyFails = true; // leave the long turn in clear
    next = toolLoop(205, "fim");
    h.mutate("chat:sendLong", { threadId, text: "q" });
    await expect(h.tick(1000)).rejects.toThrow("key service down");
    keyFails = false;
    const msg = list(h, threadId)[0]._id as string;
    const snap = h.query("@agent/lib:turnToSeal", { messageId: msg }) as { messages: Array<{ _id: string; hash: string; role: string; parts: unknown[]; text: string }>; more: boolean };
    expect(snap.messages).toHaveLength(50);
    expect(snap.more).toBe(true);
    const items = await Promise.all(
      snap.messages.map(async (m) => ({
        id: m._id,
        hash: m.hash,
        sealed: await sealToPublicKey({ doc: { shard: "global:main", table: "agent$messages", docId: m._id }, scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey, fields: { role: m.role, parts: m.parts, text: m.text }, files: [] }),
      })),
    );
    const r = h.engine.runMutation("@agent/lib:sealTurn", { items });
    expect(r.value).toEqual({ sealed: 50, dropped: [] });
    // 50 gets, the thread, two probes of its last turn and its running rows (none): not 50 × 412.
    expect(r.usage!.rowsRead).toBeLessThan(1000);
  }, 120_000);

  test("500 newer turns still pending never hide an older finished turn (CodeRabbit r4733696647)", async () => {
    const { h, threadId } = setup();
    keyFails = true;
    next = mockModel([{ text: "ANTIGA-8840" }]);
    h.mutate("chat:send", { threadId, text: "velha 8839" });
    await expect(h.tick()).rejects.toThrow("key service down");
    keyFails = false;
    // 500 turns sent, none run yet: 1,000 rows (prompt + pending answer) newer than the old turn, all to skip.
    for (let i = 0; i < 500; i++) h.mutate("chat:send", { threadId, text: `nova ${i}` });
    const msg = list(h, threadId)[0]._id as string;
    const snap = h.query("@agent/lib:turnToSeal", { messageId: msg }) as { messages: Array<{ _id: string }>; more: boolean };
    // Used to return no message (the 1,000-row slice was all skipped turns): `sealTurn` then returned 0.
    expect(snap.messages).toHaveLength(2);
    const n = (await h.runAction("chat:sealOnly", { messageId: msg })) as number;
    expect(n).toBe(2);
    expect(dump(h)).not.toContain("ANTIGA-8840");
  }, 120_000);

  test("while by_thread_seal backfills, a successful run seals nothing and does not fail; a later run seals (re-check N1)", async () => {
    const { h, threadId } = setup();
    // The deploy that adds the index stages it on a shard with messages (migrate.ts): mark it staged as that would.
    h.sql(`INSERT INTO "_ember_indexes" ("tbl", "name", "kind", "cursor", "until") VALUES ('agent$messages', 'by_thread_seal', 'db', 0, 0)`);
    h.engine.migrate();
    next = mockModel([{ text: "NA-JANELA-5521" }]);
    h.mutate("chat:send", { threadId, text: "pergunta 5520" });
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      await h.tick(); // used to throw IndexNotReady: the successful generation failed
    } finally {
      console.error = log;
    }
    expect(errors).toEqual([]);
    expect(list(h, threadId).find((m) => m.role === "assistant")).toMatchObject({ status: "success", text: "NA-JANELA-5521" });
    // The backfill finishes: the next run seals the window's turn too.
    h.sql(`DELETE FROM "_ember_indexes"`);
    h.engine.migrate();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "depois" });
    await h.tick();
    expect(list(h, threadId).every((m) => m.zeroAccess === true)).toBe(true);
    expect(dump(h)).not.toContain("NA-JANELA-5521");
  });

  test("after a successful generation, a sealing error of the component is logged, not the action's (re-check B1)", async () => {
    let boom = false;
    const { h, threadId } = setup({ beforeMutation: (name) => (boom && name === "@agent/lib:sealTurn" ? Promise.reject(Object.assign(new Error("Too many documents read"), { code: "TooManyDocumentsRead" })) : undefined) });
    boom = true;
    next = mockModel([{ text: "ok 3301" }]);
    h.mutate("chat:send", { threadId, text: "q" });
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      await h.tick(); // the generation succeeded: the action does not fail for the component's error
    } finally {
      console.error = log;
      boom = false;
    }
    expect(errors.join("\n")).toContain("Too many documents read");
    expect(list(h, threadId).find((m) => m.role === "assistant")).toMatchObject({ status: "success", text: "ok 3301" });
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "depois" });
    await h.tick();
    expect(list(h, threadId).every((m) => m.zeroAccess === true)).toBe(true);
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
    expect(dump(h)).not.toContain("turno B 2222");
  });

  test("an abort before the run started still seals the turn", async () => {
    const { h, threadId } = setup();
    h.mutate("chat:send", { threadId, text: "abortada 5512" });
    expect(h.mutate("chat:abort", { threadId })).toBe(1);
    await h.tick();
    const msgs = list(h, threadId);
    expect(msgs.map((m) => [m.role, m.status, m.zeroAccess])).toEqual([["assistant", "aborted", true], ["user", "success", true]]);
    expect(dump(h)).not.toContain("abortada 5512");
  });

  test("a turn whose seal failed is sealed by the next run of the thread (any turn, not only its own)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "primeira resposta 8812" }]);
    keyFails = true;
    h.mutate("chat:send", { threadId, text: "primeira pergunta 8811" });
    // The generation succeeded: the seal's own error is the action's.
    await expect(h.tick()).rejects.toThrow("key service down");
    expect(dump(h)).toContain("primeira resposta 8812");
    keyFails = false;
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "segunda" });
    await h.tick();
    const msgs = list(h, threadId);
    expect(msgs).toHaveLength(4);
    expect(msgs.every((m) => m.zeroAccess === true && m.text === "")).toBe(true);
    const all = dump(h);
    expect(all).not.toContain("primeira pergunta 8811");
    expect(all).not.toContain("primeira resposta 8812");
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
      // A step mutation that throws fails its step through `fail` (S2 of the fifth round: never left streaming), as a
      // model error does: the generation failed without throwing, and the seal after it stays best effort.
      await h.tick();
    } finally {
      console.error = log;
      boom = false;
    }
    expect(errors.join("\n")).toContain("key service down");
    const failed = h.sql(`SELECT "status", "error" FROM "agent$messages" WHERE "role" = 'assistant' AND "status" = 'failed'`) as Array<{ error: string }>;
    expect(failed.map((r) => r.error)).toEqual(["finishStep rpc lost"]);
    expect(h.sql(`SELECT count(*) AS n FROM "agent$messages" WHERE "status" IN ('pending', 'streaming')`)).toEqual([{ n: 0 }]);
  });

  test("sealTurn skips a message whose content changed after turnToSeal (same text and part count)", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ reasoning: "raciocinio A", error: "e", errorStatus: 400 }]);
    keyFails = true;
    h.mutate("chat:send", { threadId, text: "q" });
    // The model failure was recorded (`lib.fail`): the seal after it is best effort, its key error logged (r4733881527).
    const log = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    try {
      await h.tick();
    } finally {
      console.error = log;
    }
    expect(logged.join("\n")).toContain("key service down");
    const failed = list(h, threadId).find((m) => m.role === "assistant");
    expect(failed).toMatchObject({ status: "failed", text: "", parts: [{ type: "reasoning", text: "raciocinio A" }] });
    const snap = h.query("@agent/lib:turnToSeal", { messageId: failed._id }) as { messages: Array<{ _id: string; hash: string }> };
    const old = snap.messages.find((m) => m._id === failed._id)!;
    // A retry finishes with other content of the same shape (text "", one reasoning part) before the seal lands.
    next = mockModel([{ reasoning: "raciocinio B", error: "e", errorStatus: 400 }]);
    h.mutate("chat:retry", { messageId: failed._id });
    console.error = () => {};
    try {
      await h.tick(); // a failed generation again: the key error is logged
    } finally {
      console.error = log;
    }
    expect(list(h, threadId).find((m) => m._id === failed._id).parts).toEqual([{ type: "reasoning", text: "raciocinio B" }]);
    const staleSeal = await sealToPublicKey({ doc: { shard: "global:main", table: "agent$messages", docId: failed._id }, scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey, fields: { role: "assistant", parts: [{ type: "reasoning", text: "raciocinio A" }], text: "" }, files: [] });
    expect(h.mutate("@agent/lib:sealTurn", { items: [{ id: old._id, hash: old.hash, sealed: staleSeal }] })).toEqual({ sealed: 0, dropped: [] });
    expect(list(h, threadId).find((m) => m._id === failed._id)).toMatchObject({ parts: [{ type: "reasoning", text: "raciocinio B" }] });
  });
});
