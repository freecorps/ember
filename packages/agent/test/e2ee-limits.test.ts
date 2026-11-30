// zeroAccessHistory size limits (PR 8, fourth fix round: B2, B3, S1, S2, N3). A sealed row holds the canonical JSON of
// its content plus the envelope, so a row that fits in clear may not fit sealed (2 MiB document limit), and
// `sealToPublicKey` refuses a plaintext over 2 MiB. Before this round one such row failed every `sealTurn` batch of
// its thread, newest first, so nothing of that thread was sealed again: any member of a shared thread could switch
// zero-access off for everyone. Now such a row is refused at write time, and one that already exists is dropped (its
// content leaves the row, `unsealable: "too-large"`) while the rest of the thread keeps being sealed.
import { actionGeneric, anyComponents, defineApp, defineSchema, mutationGeneric, paginationOptsValidator, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { describe, expect, test } from "vitest";
import { Agent, agent, mockModel, SEAL_TOO_LARGE, tool, vStreamArgs, type AgentModel, type ZeroAccessHistory, type ZeroAccessSealError } from "../src/index.ts";
import { openAgentMessage, zeroAccessHistory } from "../src/e2ee.ts";
import { harness } from "./harness.ts";

const keys = generateHpkeKeyPair(HPKE_CLASSIC);
const KEY = { scope: "user:ana", epoch: 1, wkm: "hpke-x25519" as const, publicKey: keys.publicKey };
const openKey = { wkm: "hpke-x25519" as const, secretKey: keys.secretKey };
const page = { numItems: 100, cursor: null };

let next: AgentModel = mockModel([{ text: "ok" }]);
const swapped: AgentModel = { provider: "mock", modelId: "mock", stream: (r) => next.stream(r) };
/** Every `onSealError` report. */
const reports: ZeroAccessSealError[] = [];
/** Per test: what the hooks do. */
const hooks: { keyThrows?: unknown; badSeal?: boolean; sealThrowsFor?: string } = {};
/** What the `key` hook was asked for. */
const keyCalls: Array<{ threadId: string; userId?: string }> = [];
const base = zeroAccessHistory({
  key: (_ctx, thread) => {
    keyCalls.push(thread);
    if (hooks.keyThrows !== undefined) throw hooks.keyThrows;
    return KEY;
  },
  onSealError: (e) => void reports.push(e),
});
const za: ZeroAccessHistory = {
  key: base.key,
  onSealError: base.onSealError!,
  seal: async (o) => {
    if (hooks.sealThrowsFor !== undefined && JSON.stringify(o.fields).includes(hooks.sealThrowsFor)) throw new Error("seal hook broke on this message");
    const e = (await base.seal(o)) as Record<string, unknown>;
    return hooks.badSeal ? { ...e, wkm: "scope-aes-gcm" } : e;
  },
};
const bank = new Agent(anyComponents.agent, {
  name: "bank",
  model: swapped,
  action: "chat:generate",
  retry: false,
  maxSteps: 3,
  tools: { big: tool({ description: "big", args: {}, handler: async () => '"'.repeat(1_100_000) }) },
  zeroAccessHistory: za,
});
// The same component without zeroAccessHistory: rows written before it was turned on (no write-time refusal).
const plain = new Agent(anyComponents.agent, { name: "bank", model: swapped, action: "chat:generate", retry: false });

const fns = {
  chat: {
    createThread: mutationGeneric({ args: {}, handler: (ctx: any) => bank.createThread(ctx, { userId: "ana" }) }),
    send: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, a) }),
    sendAs: mutationGeneric({ args: { threadId: v.string(), text: v.string(), userId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, a) }),
    save: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
    savePlain: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => plain.saveMessage(ctx, a) }),
    answer: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, { threadId: a.threadId }) }),
    retry: mutationGeneric({ args: { messageId: v.string() }, handler: (ctx: any, a: any) => bank.retry(ctx, a.messageId) }),
    messages: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx: any, a: any) => bank.listMessages(ctx, a) }),
    generate: bank.action(),
    sealOnly: actionGeneric({ args: { messageId: v.string() }, handler: (ctx: any, a: any) => bank.sealTurn(ctx, a.messageId) }),
  },
};

function setup(limits?: Record<string, number>) {
  for (const k of Object.keys(hooks)) delete hooks[k as keyof typeof hooks];
  reports.length = 0;
  keyCalls.length = 0;
  next = mockModel([{ text: "ok" }]);
  const h = harness({ schema: defineSchema({ tables: {} }), functions: fns, app: defineApp().use(agent), ...(limits ? { limits } : {}) });
  return { h, threadId: h.mutate("chat:createThread", {}) as string };
}
type H = ReturnType<typeof setup>["h"];
const list = (h: H, threadId: string) => (h.query("chat:messages", { threadId, paginationOpts: page }) as { page: any[] }).page;
const count = (h: H, where: string) => Number((h.sql(`SELECT count(*) AS n FROM "agent$messages" WHERE ${where}`)[0] as { n: number }).n);
/** Finished messages with content in clear. */
const clearFinished = (h: H) => count(h, `"sealedAt" IS NULL AND "status" IN ('success', 'failed', 'aborted')`);
/** Whether `needle` is anywhere in the shard (every table, bytes decoded). */
const inShard = (h: H, needle: string) =>
  h.sql(`SELECT name FROM sqlite_master WHERE type = 'table'`).some((t: any) =>
    h.sql(`SELECT * FROM "${t.name}"`).some((r: any) => Object.values(r).some((x) => (x instanceof Uint8Array ? new TextDecoder().decode(x) : String(x)).includes(needle))),
  );
async function quietly<T>(f: () => Promise<T>): Promise<{ value?: T; threw?: unknown; logs: string[] }> {
  const logs: string[] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => void logs.push(a.map(String).join(" ").slice(0, 400));
  try {
    return { value: await f(), logs };
  } catch (threw) {
    return { threw, logs };
  } finally {
    console.error = log;
  }
}

// The two size bands of the re-check's probes: plain text just under the 2 MiB document limit in clear (text and its
// text part: ~2 × 1,048,440 bytes), and ~1.4 MB of quotes (its canonical JSON, with escapes, is ~2.8 MB).
const BANDS = [
  { name: "plain text just under 2 MiB in clear", text: `PLAIN-7781${"a".repeat(1_048_430)}` },
  { name: "~1.4 MB of quotes (JSON escaping doubles them)", text: `QUOTE-7782${'"'.repeat(700_000)}` },
];

describe("zeroAccessHistory: sealing size limits", () => {
  for (const band of BANDS) {
    test(`write time: a prompt that could not be sealed is refused (${band.name})`, async () => {
      const { h, threadId } = setup();
      // Fits in clear: the same prompt is saved by an agent without zeroAccessHistory.
      const plainThread = h.mutate("chat:createThread", {}) as string;
      h.mutate("chat:savePlain", { threadId: plainThread, text: band.text });
      for (const fn of ["chat:save", "chat:send"]) {
        let err: any;
        try {
          h.mutate(fn, { threadId, text: band.text });
        } catch (e) {
          err = e;
        }
        expect(err).toMatchObject({ code: "DocumentTooLarge" });
        expect(String(err.message)).toContain(SEAL_TOO_LARGE);
      }
      expect(list(h, threadId)).toEqual([]);
    }, 60_000);

    test(`a row already in clear that cannot be sealed is dropped, the rest of the thread is sealed, later turns too (${band.name})`, async () => {
      const { h, threadId } = setup();
      // The probe: the oversized row (saved before zeroAccessHistory), then 3 more turns. Before: all 6 rows in clear, no throw.
      h.mutate("chat:savePlain", { threadId, text: band.text });
      const marker = band.text.slice(0, 10);
      const runs: unknown[] = [];
      for (let i = 0; i < 4; i++) {
        next = mockModel([{ text: `SECRET-ANSWER-${i}` }]);
        if (i === 0) h.mutate("chat:answer", { threadId });
        else h.mutate("chat:send", { threadId, text: `SECRET-Q-${i}` });
        const r = await quietly(() => h.tick());
        runs.push(r.threw);
        if (i === 0) expect(r.logs.join("\n")).toContain("agent: zero-access seal failed: 1 message(s)");
      }
      expect(runs).toEqual([undefined, undefined, undefined, undefined]);
      expect(clearFinished(h)).toBe(0);
      for (let i = 0; i < 4; i++) expect(inShard(h, `SECRET-ANSWER-${i}`)).toBe(false);
      expect(inShard(h, marker)).toBe(false);
      const msgs = list(h, threadId);
      expect(msgs).toHaveLength(8);
      const dropped = msgs.filter((m) => m.unsealable);
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toMatchObject({ role: "user", text: "", parts: [], zeroAccess: true, unsealable: "too-large" });
      expect(dropped[0].sealed).toBeUndefined();
      expect(msgs.filter((m) => m.sealed !== undefined)).toHaveLength(7);
      expect(reports).toEqual([expect.objectContaining({ reason: "too-large", threadId, messageIds: [dropped[0]._id] })]);
      // The client gets a placeholder for it and opens the others.
      const opened = await Promise.all(msgs.map((m) => openAgentMessage(m, { key: openKey, scope: "user:ana", shard: "global:main" })));
      expect(opened.find((o) => o.unsealable)).toEqual({ role: "user", parts: [], text: "", unsealable: "too-large", provenance: "zero-access" });
      expect(opened.filter((o) => o.text.startsWith("SECRET-ANSWER-"))).toHaveLength(4);
      // A dropped message is never picked again.
      expect((h.query("@agent/lib:turnToSeal", { messageId: msgs[0]._id }) as { messages: unknown[] }).messages).toEqual([]);
    }, 120_000);
  }

  test("a model answer that could not be sealed fails its step (SEAL_TOO_LARGE), nothing in clear; the thread keeps sealing", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: `BIG-ANSWER-5150${'"'.repeat(700_000)}` }]);
    h.mutate("chat:send", { threadId, text: "Q-5151" });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeUndefined();
    const answer = list(h, threadId).find((m) => m.role === "assistant");
    expect(answer).toMatchObject({ status: "failed", zeroAccess: true, text: "" });
    expect((await openAgentMessage(answer, { key: openKey, scope: "user:ana", shard: "global:main" })).error).toBe(SEAL_TOO_LARGE);
    expect(inShard(h, "BIG-ANSWER-5150")).toBe(false);
    expect(inShard(h, "Q-5151")).toBe(false);
    next = mockModel([{ text: "SMALL-5152" }]);
    h.mutate("chat:send", { threadId, text: "again" });
    await h.tick();
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "SMALL-5152")).toBe(false);
  }, 60_000);

  test("tool results that could not be sealed fail the tool step, nothing in clear", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ toolCalls: [{ toolName: "big", args: {} }] }, { text: "never" }]);
    h.mutate("chat:send", { threadId, text: "Q-6160" });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeUndefined();
    const msgs = list(h, threadId);
    expect(msgs.find((m) => m.role === "tool")).toMatchObject({ status: "failed", zeroAccess: true });
    expect(msgs.some((m) => m.role === "assistant" && m.stepOrder === 3)).toBe(false);
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, '""""""""""')).toBe(false);
  }, 60_000);

  test("a sealed patch over a lower document limit is dropped, never fails the batch (the engine's refusal is caught)", async () => {
    // 64 KiB documents: 30,000 quotes fit in clear (~60 KB) and not sealed (~120 KB of JSON); the bound in
    // `turnToSeal` uses the 2 MiB default, so this one reaches the seal and the mutation.
    const { h, threadId } = setup({ documentSize: 64 * 1024 });
    h.mutate("chat:savePlain", { threadId, text: `LOW-LIMIT-8090${'"'.repeat(30_000)}` });
    h.mutate("chat:savePlain", { threadId, text: "SMALL-8091" });
    next = mockModel([{ text: "SMALL-8092" }]);
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeUndefined();
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "LOW-LIMIT-8090")).toBe(false);
    expect(inShard(h, "SMALL-8091")).toBe(false);
    expect(list(h, threadId).filter((m) => m.unsealable)).toHaveLength(1);
  }, 60_000);

  test("a dropped message's turn cannot be retried (its prompt is gone), and it gives the model no context", async () => {
    const { h, threadId } = setup();
    h.mutate("chat:savePlain", { threadId, text: `CTX-9001${'"'.repeat(700_000)}` });
    next = mockModel([{ text: "partial", error: "boom", errorStatus: 400 }]);
    h.mutate("chat:answer", { threadId });
    await quietly(() => h.tick());
    const failed = list(h, threadId).find((m) => m.role === "assistant");
    expect(failed.status).toBe("failed");
    expect(h.mutate("chat:retry", { messageId: failed._id })).toBe(false);
  }, 60_000);

  test("turnToSeal caps a batch by bytes too (8 MiB of plaintext, at least one message); the thread is sealed over calls (S2)", async () => {
    const { h, threadId } = setup();
    // 10 rows of ~1.8 MB to seal each (900 KB of text, in `text` and in its part): 18 MB, one batch by count.
    for (let i = 0; i < 10; i++) h.mutate("chat:savePlain", { threadId, text: `BULK-${i}-${"b".repeat(900_000)}` });
    h.mutate("chat:savePlain", { threadId, text: "last" });
    const msg = list(h, threadId)[0]._id as string;
    // The last turn (saved, unanswered) is skipped: 10 candidates.
    const snap = h.query("@agent/lib:turnToSeal", { messageId: msg }) as { messages: Array<{ text: string; parts: unknown[] }>; more: boolean };
    const bytes = snap.messages.reduce((n, m) => n + m.text.length * 2, 0);
    expect(snap.more).toBe(true);
    expect(snap.messages.length).toBeGreaterThanOrEqual(1);
    expect(snap.messages.length).toBeLessThan(10);
    expect(bytes).toBeLessThan(8 * 1024 * 1024 + 2 * 1024 * 1024);
    // One huge row alone is still a batch of one.
    const n = (await h.runAction("chat:sealOnly", { messageId: msg })) as number;
    expect(n).toBe(10);
    expect(clearFinished(h)).toBe(1); // "last": the thread's unanswered last turn
  }, 120_000);
});

describe("zeroAccessHistory: hook failures (S1, N3)", () => {
  test("a seal hook that returns a non-hpke envelope fails the action (the hook's error), and is reported", async () => {
    const { h, threadId } = setup();
    hooks.badSeal = true;
    next = mockModel([{ text: "S1-ANSWER-4040" }]);
    h.mutate("chat:send", { threadId, text: "Q" });
    const r = await quietly(() => h.tick());
    expect(String((r.threw as Error)?.message)).toContain("zeroAccessHistory.seal must return an hpke-* E2eeEnvelope");
    expect(reports.map((x) => x.reason)).toContain("hook");
    // Nothing was written with the bad envelope.
    expect(list(h, threadId).some((m) => m.sealed !== undefined)).toBe(false);
  });

  test("one message the seal hook cannot seal leaves only itself in clear: the rest of the batch is sealed", async () => {
    const { h, threadId } = setup();
    hooks.keyThrows = new Error("key down");
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "POISON-3030" });
    await quietly(() => h.tick());
    delete hooks.keyThrows;
    hooks.sealThrowsFor = "POISON-3030";
    next = mockModel([{ text: "OTHER-3031" }]);
    h.mutate("chat:send", { threadId, text: "Q-3032" });
    const r = await quietly(() => h.tick());
    expect(String((r.threw as Error)?.message)).toBe("seal hook broke on this message");
    expect(reports.at(-1)).toMatchObject({ reason: "hook", threadId });
    expect(clearFinished(h)).toBe(1);
    expect(inShard(h, "OTHER-3031")).toBe(false);
    expect(inShard(h, "POISON-3030")).toBe(true);
  });

  test("a key hook that throws a primitive is still the hook's error: the action fails (N3)", async () => {
    const { h, threadId } = setup();
    hooks.keyThrows = "key service said no";
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "Q" });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeInstanceOf(Error);
    expect((r.threw as Error).message).toBe("key service said no");
    expect((r.threw as Error & { cause?: unknown }).cause).toBe("key service said no");
    expect(reports.at(-1)).toMatchObject({ reason: "hook" });
  });

  test("a model failure recorded by `generate` (no throw) keeps the seal best effort: a key error then is logged, not the action's (CodeRabbit r4733881527)", async () => {
    const { h, threadId } = setup();
    hooks.keyThrows = new Error("key down after a model failure");
    next = mockModel([{ text: "partial", error: "upstream 500", errorStatus: 400 }]);
    h.mutate("chat:send", { threadId, text: "Q" });
    const r = await quietly(() => h.tick());
    // Used to fail the action with the key error, as if the generation had succeeded.
    expect(r.threw).toBeUndefined();
    expect(r.logs.join("\n")).toContain("agent: zero-access seal failed after a failed generation: key down after a model failure");
    expect(list(h, threadId).find((m) => m.role === "assistant")).toMatchObject({ status: "failed", error: "upstream 500" });
  });

  test("a hook error that cannot be printed (cyclic, throwing toString) never replaces the outcome (CodeRabbit r4733881532)", async () => {
    const { h, threadId } = setup();
    const cyclic: Record<string, unknown> = { toString: () => { throw new Error("no toString"); } };
    cyclic.self = cyclic;
    hooks.keyThrows = cyclic;
    next = mockModel([{ text: "partial", error: "upstream 500", errorStatus: 400 }]);
    h.mutate("chat:send", { threadId, text: "Q" });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeUndefined();
    expect(r.logs.join("\n")).toContain("agent: zero-access seal failed after a failed generation: unprintable error");
    // After a successful generation it is the action's error: the very value the hook threw.
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "Q2" });
    const r2 = await quietly(() => h.tick());
    expect(r2.threw).toBe(cyclic);
  });
});

describe("zeroAccessHistory: the key is the thread's (CodeRabbit r4733881536)", () => {
  test("a per-message userId override never picks the key the thread is sealed to: the thread's owner does", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:send", { threadId, text: "from the owner" });
    await h.tick();
    next = mockModel([{ text: "ok" }]);
    h.mutate("chat:sendAs", { threadId, text: "from an override", userId: "mallory" });
    await h.tick();
    expect(keyCalls.length).toBeGreaterThan(0);
    expect(keyCalls.every((c) => c.userId === "ana" && c.threadId === threadId)).toBe(true);
    expect(clearFinished(h)).toBe(0);
  });
});
