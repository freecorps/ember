// zeroAccessHistory limits, fifth fix round of PR 8 (security re-check 4: B1, S1, S2, N1, N2, N3). Each case failed
// before this round:
// - B1: `sealToPublicKey` refuses more than `E2EE_LIMITS.files` (256) distinct file ids (or an id it cannot bind), so
//   such a prompt was saved, then failed every seal (the hook threw), stayed in clear and failed every generation.
// - S1: the write-time check measured the row without `_id`/`_creationTime`, the seal-time check with them: a prompt
//   within ~70 bytes of the limit was accepted, then dropped although its seal fitted.
// - S2: a `toolResults`/`finishStep` mutation that threw (tool JSON nested 6,000 deep) left the turn streaming, so the
//   sealer skipped it and its prompt stayed in clear.
// - N1: an oversized `fail`/`abort` reason dropped the streamed text with it.
// - N2: one message the seal hook could not seal ended the call: a backlog was sealed one batch per run.
// - N3: an envelope whose `files` did not match the message's file ids was accepted.
// - CodeRabbit r4734006391: with a project `documentSize` below 2 MiB, a step the engine refused (`finishStep`, `fail`,
//   `abort`) threw and left the turn streaming, skipped by the sealer forever.
// - Advisory (a): a run whose action died left its turn streaming (and in clear) until someone aborted it.
import { anyComponents, defineApp, defineSchema, mutationGeneric, paginationOptsValidator, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID } from "@freecorps/ember-e2ee/crypto";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import { describe, expect, test } from "vitest";
import { Agent, agent, MESSAGE_TOO_LARGE, mockModel, RUN_EXPIRED, SEAL_FILES, SEAL_TOO_LARGE, vStreamArgs, type AgentModel, type ZeroAccessHistory, type ZeroAccessSealError } from "../src/index.ts";
import { openAgentMessage } from "../src/e2ee.ts";
import { harness } from "./harness.ts";

const pq = generateHpkeKeyPair(HPKE_PQ_HYBRID);
const classic = generateHpkeKeyPair(HPKE_CLASSIC);
/** `pq-max`: the largest envelope a hook can return (a 256-character scope of 3-byte characters, the PQ `wk`, gid 128 × 3 bytes, fv 64 × 3 bytes). */
const cfg: { mode: "classic" | "pq-max"; deep: number; dropFiles?: boolean; throwFor?: string } = { mode: "classic", deep: 1 };
const BIGSCOPE = "€".repeat(256);
const keyOf = () =>
  cfg.mode === "pq-max"
    ? { scope: BIGSCOPE, epoch: Number.MAX_SAFE_INTEGER, wkm: "hpke-x25519-mlkem768" as const, publicKey: pq.publicKey }
    : { scope: "user:ana", epoch: 1, wkm: "hpke-x25519" as const, publicKey: classic.publicKey };
const openKey = { wkm: "hpke-x25519" as const, secretKey: classic.secretKey };
const reports: ZeroAccessSealError[] = [];
/** Messages the seal hook was asked to seal (by a marker in their text). */
const sealCalls: string[] = [];
const za: ZeroAccessHistory = {
  key: () => keyOf(),
  onSealError: (e) => void reports.push(e),
  seal: async (o) => {
    const text = typeof o.fields.text === "string" ? o.fields.text.slice(0, 16) : "";
    sealCalls.push(text);
    if (cfg.throwFor !== undefined && text.startsWith(cfg.throwFor)) throw new Error("seal hook broke on this message");
    return sealToPublicKey({
      doc: o.doc,
      scope: o.key.scope,
      epoch: o.key.epoch,
      wkm: o.key.wkm,
      publicKey: o.key.publicKey,
      fields: o.fields,
      files: cfg.dropFiles ? [] : o.files,
      ...(cfg.mode === "pq-max" ? { gid: "€".repeat(128), fv: "€".repeat(64) } : {}),
    });
  },
};
let next: AgentModel = mockModel([{ text: "ok" }]);
const swapped: AgentModel = { provider: "mock", modelId: "mock", stream: (r) => next.stream(r) };
const deep = (n: number) => {
  let x: unknown = "leaf";
  for (let i = 0; i < n; i++) x = { a: x };
  return x;
};
const bank = new Agent(anyComponents.agent, {
  name: "bank",
  model: swapped,
  action: "chat:generate",
  retry: false,
  maxSteps: 3,
  zeroAccessHistory: za,
  tools: { deep: { description: "deep", args: {}, handler: async () => deep(cfg.deep) } as never },
});
// The same component without zeroAccessHistory: rows written before it was turned on (no write-time refusal).
const plain = new Agent(anyComponents.agent, { name: "bank", model: swapped, action: "chat:generatePlain", retry: false });
const fns = {
  chat: {
    createThread: mutationGeneric({ args: {}, handler: (ctx: any) => bank.createThread(ctx, { userId: "ana" }) }),
    save: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
    saveParts: mutationGeneric({ args: { threadId: v.string(), parts: v.any() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
    savePartsPlain: mutationGeneric({ args: { threadId: v.string(), parts: v.any() }, handler: (ctx: any, a: any) => plain.saveMessage(ctx, a) }),
    savePlain: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => plain.saveMessage(ctx, a) }),
    send: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, a) }),
    answer: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, { threadId: a.threadId }) }),
    messages: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx: any, a: any) => bank.listMessages(ctx, a) }),
    sendPlain: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => plain.sendMessage(ctx, a) }),
    abort: mutationGeneric({ args: { messageId: v.string(), reason: v.optional(v.string()) }, handler: (ctx: any, a: any) => bank.abort(ctx, { messageId: a.messageId }, a.reason) }),
    generate: bank.action(),
    generatePlain: plain.action(),
  },
};
function setup(mode: "classic" | "pq-max" = "classic", limits?: Record<string, number>) {
  cfg.mode = mode;
  cfg.deep = 1;
  delete cfg.dropFiles;
  delete cfg.throwFor;
  reports.length = 0;
  sealCalls.length = 0;
  next = mockModel([{ text: "ok" }]);
  const h = harness({ schema: defineSchema({ tables: {} }), functions: fns, app: defineApp().use(agent), ...(limits ? { limits } : {}) });
  return { h, threadId: h.mutate("chat:createThread", {}) as string };
}
type H = ReturnType<typeof setup>["h"];
const list = (h: H, threadId: string) => (h.query("chat:messages", { threadId, paginationOpts: { numItems: 200, cursor: null } }) as { page: any[] }).page;
const count = (h: H, where: string) => Number((h.sql(`SELECT count(*) AS n FROM "agent$messages" WHERE ${where}`)[0] as { n: number }).n);
const clearFinished = (h: H) => count(h, `"sealedAt" IS NULL AND "status" IN ('success', 'failed', 'aborted')`);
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
/** Ready `_files` rows (what a stored file part references). */
function files(h: H, ids: string[]) {
  // No bound parameters in `h.sql`: a SQL literal (quotes doubled; U+0000 through char(0)).
  const lit = (s: string) => s.split("\u0000").map((x) => `'${x.replaceAll("'", "''")}'`).join(" || char(0) || ");
  for (const [i, id] of ids.entries()) h.sql(`INSERT INTO "_files" ("id","refcount","state","key","token","created_at","updated_at") VALUES (${lit(id)},0,'ready','k${i}','t',1,1)`);
}
const fileParts = (ids: string[]) => ids.map((file) => ({ type: "file", file, mimeType: "text/plain" }));
const ids = (n: number, prefix = "f") => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("B1: file ids an envelope cannot bind", () => {
  test("write time: more than 256 distinct file parts are refused (SEAL_FILES); 256, or more parts of 256 ids, are saved and sealed", async () => {
    const { h, threadId } = setup();
    files(h, ids(257));
    let err: any;
    try {
      h.mutate("chat:saveParts", { threadId, parts: [{ type: "text", text: "FILES-SECRET-1" }, ...fileParts(ids(257))] });
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe("ValidationError");
    expect(String(err?.message)).toContain(SEAL_FILES);
    expect(inShard(h, "FILES-SECRET-1")).toBe(false);
    // 256 distinct ids, each one twice: the envelope's list is deduplicated.
    h.mutate("chat:saveParts", { threadId, parts: [{ type: "text", text: "FILES-OK-2" }, ...fileParts([...ids(256), ...ids(256)])] });
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeUndefined();
    expect(reports).toEqual([]);
    expect(clearFinished(h)).toBe(0);
    const user = list(h, threadId).find((m) => m.role === "user");
    expect(user.sealed.files).toHaveLength(256);
    expect(user.unsealable).toBeUndefined();
  });

  for (const [name, bad] of [
    ["an id over 128 characters", "x".repeat(129)],
    ["an id with a comma", "a,b"],
    ["an id with U+0000", "a\u0000b"],
  ] as const) {
    test(`write time: ${name} is refused (SEAL_FILES)`, () => {
      const { h, threadId } = setup();
      files(h, [bad]);
      expect(() => h.mutate("chat:saveParts", { threadId, parts: [{ type: "text", text: "BAD-ID" }, ...fileParts([bad])] })).toThrow(SEAL_FILES);
    });
  }

  test("a row already in clear with 257 file parts is dropped (unsealable: files), the thread is sealed, the generation succeeds", async () => {
    const { h, threadId } = setup();
    files(h, ids(257));
    h.mutate("chat:savePartsPlain", { threadId, parts: [{ type: "text", text: "FILES-SECRET-3" }, ...fileParts(ids(257))] });
    for (let i = 0; i < 2; i++) {
      next = mockModel([{ text: `A${i}` }]);
      h.mutate(i === 0 ? "chat:answer" : "chat:send", i === 0 ? { threadId } : { threadId, text: `Q${i}` });
      const r = await quietly(() => h.tick());
      expect(r.threw).toBeUndefined();
    }
    expect(inShard(h, "FILES-SECRET-3")).toBe(false);
    expect(clearFinished(h)).toBe(0);
    const msgs = list(h, threadId);
    const dropped = msgs.filter((m) => m.unsealable);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ role: "user", text: "", zeroAccess: true, unsealable: "files" });
    // Its file parts stay (their refcounts), nothing else.
    expect(dropped[0].parts).toHaveLength(257);
    expect(dropped[0].parts.every((p: any) => p.type === "file")).toBe(true);
    expect(reports.map((x) => [x.reason, x.messageIds])).toEqual([["files", [dropped[0]._id]]]);
    const opened = await openAgentMessage(dropped[0], { key: openKey, scope: "user:ana", shard: "global:main" });
    expect(opened).toMatchObject({ text: "", unsealable: "files", provenance: "zero-access" });
  });
});

describe("S1: the write-time and seal-time checks agree at the exact boundary", () => {
  const tries = (h: H, threadId: string, text: string) => {
    try {
      h.mutate("chat:save", { threadId, text });
      return true;
    } catch (e: any) {
      if (e?.code !== "DocumentTooLarge") throw e;
      return false;
    }
  };
  for (const [mode, name, ch] of [
    ["classic", "ascii", "a"],
    ["classic", "quotes", '"'],
    ["pq-max", "ascii", "a"],
    ["pq-max", "control characters", "\u0001"],
  ] as const) {
    test(`${mode}, ${name}: the largest prompt accepted is sealed, one more character is refused`, async () => {
      const { h, threadId } = setup(mode);
      const scratch = h.mutate("chat:createThread", {}) as string;
      let lo = 0;
      let hi = 2 * 1024 * 1024;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (tries(h, scratch, ch.repeat(mid))) lo = mid;
        else hi = mid - 1;
      }
      expect(tries(h, threadId, ch.repeat(lo + 1))).toBe(false);
      expect(tries(h, threadId, ch.repeat(lo))).toBe(true);
      h.mutate("chat:answer", { threadId });
      const r = await quietly(() => h.tick());
      expect(r.threw).toBeUndefined();
      const user = list(h, threadId).find((m) => m.role === "user");
      expect(user.unsealable).toBeUndefined();
      expect(user.sealed).toBeDefined();
      expect(reports.filter((x) => x.messageIds.includes(user._id))).toEqual([]);
    }, 120_000);
  }
});

describe("S2: a step mutation that throws fails the step, and the turn is sealed", () => {
  test("tool JSON nested 6,000 deep: the tool step fails (not left streaming), nothing of the turn stays in clear", async () => {
    const { h, threadId } = setup();
    cfg.deep = 6000;
    next = mockModel([{ toolCalls: [{ toolName: "deep", args: {} }] }, { text: "done" }]);
    h.mutate("chat:send", { threadId, text: "DEEP-PROMPT-777" });
    await quietly(() => h.tick());
    expect(count(h, `"status" IN ('pending', 'streaming')`)).toBe(0);
    const tool = list(h, threadId).find((m) => m.role === "tool");
    expect(tool.status).toBe("failed");
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "DEEP-PROMPT-777")).toBe(false);
  });
});

describe("N1: an oversized failure reason is cut, the streamed text it came with is kept", () => {
  test("a model error of 2.5 MB: the streamed text is sealed with the error cut, not dropped", async () => {
    const { h, threadId } = setup();
    next = mockModel([{ text: "STREAMED-KEEP-1", error: `E${"x".repeat(2_500_000)}` }]);
    h.mutate("chat:send", { threadId, text: "Q" });
    await quietly(() => h.tick());
    const answer = list(h, threadId).find((m) => m.role === "assistant");
    expect(answer.status).toBe("failed");
    expect(answer.unsealable).toBeUndefined();
    const opened = await openAgentMessage(answer, { key: openKey, scope: "user:ana", shard: "global:main" });
    expect(opened.text).toBe("STREAMED-KEEP-1");
    expect(opened.error!.startsWith("Exxx")).toBe(true);
    expect(opened.error!.length).toBeLessThan(4096);
    expect(opened.error).not.toContain(SEAL_TOO_LARGE);
  });
});

describe("N2: a message the seal hook cannot seal does not stop the call", () => {
  test("a backlog of 120 rows with a failing row at the top is sealed in one call; only that row stays in clear", async () => {
    const { h, threadId } = setup();
    // 120 finished rows written before zeroAccessHistory (3 batches of 50), the newest one the hook cannot seal.
    for (let i = 0; i < 119; i++) h.mutate("chat:savePlain", { threadId, text: `OLD-${i}` });
    h.mutate("chat:savePlain", { threadId, text: "BROKEN-ROW" });
    cfg.throwFor = "BROKEN-ROW";
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    // The hook's own failure is still the action's (after a successful generation), once the rest is written.
    expect(String((r.threw as Error | undefined)?.message)).toContain("seal hook broke");
    expect(clearFinished(h)).toBe(1);
    expect(inShard(h, "BROKEN-ROW")).toBe(true);
    // Asked once, not once per round.
    expect(sealCalls.filter((x) => x === "BROKEN-ROW")).toHaveLength(1);
    expect(reports.filter((x) => x.reason === "hook")).toHaveLength(1);
  });
});

describe("N3: the envelope's files must be the message's file ids", () => {
  test("a seal hook that leaves the file ids out of the envelope is the hook's error; the row stays for the next run", async () => {
    const { h, threadId } = setup();
    files(h, ["fa", "fb"]);
    h.mutate("chat:saveParts", { threadId, parts: [{ type: "text", text: "WITH-FILES" }, ...fileParts(["fb", "fa", "fb"])] });
    cfg.dropFiles = true;
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    expect(String((r.threw as Error | undefined)?.message)).toContain("zeroAccessHistory.seal must return");
    const user = list(h, threadId).find((m) => m.role === "user");
    expect(user.sealed).toBeUndefined();
    expect(user.text).toBe("WITH-FILES");
    // A correct hook seals it on the next run, with the canonical list.
    delete cfg.dropFiles;
    h.mutate("chat:send", { threadId, text: "next" });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    const sealed = list(h, threadId).find((m) => m._id === user._id);
    expect(sealed.sealed.files).toEqual(["fa", "fb"]);
    expect(clearFinished(h)).toBe(0);
  });
});

describe("a project documentSize below 2 MiB never leaves a step streaming (CodeRabbit r4734006391)", () => {
  const limits = { documentSize: 64 * 1024 };
  for (const za of [true, false]) {
    test(`${za ? "zeroAccessHistory" : "no zeroAccessHistory"}: a 40,000-character answer fails its step with its content dropped; a 10,000-character one is kept`, async () => {
      const { h, threadId } = setup("classic", limits);
      const send = za ? "chat:send" : "chat:sendPlain";
      next = mockModel([{ text: `BIG-ANSWER-${"b".repeat(40_000)}` }], { chunkSize: 4000 });
      h.mutate(send, { threadId, text: "Q1" });
      const r = await quietly(() => h.tick());
      expect(r.threw).toBeUndefined();
      expect(count(h, `"status" IN ('pending', 'streaming')`)).toBe(0);
      const big = list(h, threadId).find((m) => m.role === "assistant");
      expect(big.status).toBe("failed");
      expect(inShard(h, "BIG-ANSWER-")).toBe(false);
      next = mockModel([{ text: `SMALL-ANSWER-${"s".repeat(10_000)}` }], { chunkSize: 4000 });
      h.mutate(send, { threadId, text: "Q2" });
      expect((await quietly(() => h.tick())).threw).toBeUndefined();
      const small = list(h, threadId).find((m) => m.role === "assistant" && m._id !== big._id);
      expect([small.status, small.error]).toEqual(["success", undefined]);
      if (za) {
        expect(clearFinished(h)).toBe(0);
        const opened = await Promise.all([big, small].map((m) => openAgentMessage(m, { key: openKey, scope: "user:ana", shard: "global:main" })));
        expect(opened[0]!.text).toBe("");
        expect(opened[0]!.error).toBe(MESSAGE_TOO_LARGE);
        expect(opened[1]!.text).toBe(`SMALL-ANSWER-${"s".repeat(10_000)}`);
      } else {
        expect(big).toMatchObject({ text: "", parts: [], error: MESSAGE_TOO_LARGE });
        expect(small.text).toBe(`SMALL-ANSWER-${"s".repeat(10_000)}`);
      }
    });
  }

  test("abort of a step with 40,000 streamed characters: aborted (content dropped), sealed by the run abort schedules", async () => {
    const { h, threadId } = setup("classic", limits);
    const { responseId } = h.mutate("chat:send", { threadId, text: "Q" }) as { responseId: string };
    // The run started and streamed (its action is still running, so the job queue only holds it).
    const started = h.mutate("@agent/lib:start", { messageId: responseId, recentMessages: 5 }) as { runId: string };
    for (let i = 0; i < 10; i++) h.mutate("@agent/lib:appendDelta", { messageId: responseId, runId: started.runId, seq: i, text: (i === 0 ? "STREAMED-" : "") + "d".repeat(4000) });
    expect(h.mutate("chat:abort", { messageId: responseId, reason: "user stopped" })).toBe(1);
    const m = list(h, threadId).find((x) => x._id === responseId);
    expect(m).toMatchObject({ status: "aborted", text: "", error: `user stopped; ${MESSAGE_TOO_LARGE}` });
    await quietly(() => h.tick());
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "STREAMED-")).toBe(false);
  });
});

describe("advisory (a): a run whose action died is expired, its turn sealed", () => {
  test("a step left streaming for over maxRunMs is aborted (RUN_EXPIRED) and sealed by the next run of the thread; a recent one is left alone", async () => {
    const { h, threadId } = setup();
    const { responseId } = h.mutate("chat:send", { threadId, text: "DEAD-RUN-PROMPT" }) as { responseId: string };
    // The run starts, streams a bit, and its isolate dies: nothing finishes the step (the job is gone).
    const started = h.mutate("@agent/lib:start", { messageId: responseId, recentMessages: 5 }) as { runId: string };
    h.mutate("@agent/lib:appendDelta", { messageId: responseId, runId: started.runId, seq: 0, text: "PARTIAL-" });
    h.advance(30 * 60_000);
    h.mutate("chat:send", { threadId, text: "Q2" });
    await quietly(() => h.tick());
    // 30 minutes: under the default maxRunMs (1 hour), still taken as running.
    expect(list(h, threadId).find((x) => x._id === responseId).status).toBe("streaming");
    expect(inShard(h, "DEAD-RUN-PROMPT")).toBe(true);
    h.advance(31 * 60_000);
    h.mutate("chat:send", { threadId, text: "Q3" });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    const dead = list(h, threadId).find((x) => x._id === responseId);
    expect(dead.status).toBe("aborted");
    const opened = await openAgentMessage(dead, { key: openKey, scope: "user:ana", shard: "global:main" });
    expect(opened).toMatchObject({ text: "PARTIAL-", error: RUN_EXPIRED });
    expect(count(h, `"status" IN ('pending', 'streaming')`)).toBe(0);
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "DEAD-RUN-PROMPT")).toBe(false);
  });
});
