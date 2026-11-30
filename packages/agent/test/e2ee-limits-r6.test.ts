// zeroAccessHistory, sixth fix round of PR 8 (CodeRabbit review of 933c9e40). Each case failed before this round:
// - r4734133315: a thread-wide `abort` from a zero-access Agent rescheduled the action of the first stopped row; with a
//   plain Agent's row first, that action never sealed, and the zero-access prompt stayed in clear.
// - r4734133300: the seal hook got the very `files` array the envelope was then checked against: a hook that emptied
//   it had an envelope binding none of the message's files accepted.
// - r4734133303: a hook failure in a batch whose `lib.sealTurn` mutation then threw was never reported to the app (the
//   component's error, only logged after a successful generation, ended the call first).
// - r4734133311: `lib.start` failing the step (a context search with search off) returned null, read as "done": a
//   key hook that then threw became the action's error, although the generation had failed.
// - Advisory (a): a `pending` step whose job ended without starting it (its last attempt failed) stayed pending: the
//   sealer skipped its turn and its prompt stayed in clear forever.
import { anyComponents, defineApp, defineSchema, internalActionGeneric, mutationGeneric, paginationOptsValidator, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import { describe, expect, test } from "vitest";
import { Agent, agent, mockModel, RUN_EXPIRED, vStreamArgs, type ZeroAccessHistory, type ZeroAccessSealError } from "../src/index.ts";
import { DEFAULT_MAX_RUN_MS } from "../src/agent.ts";
import { PENDING_GRACE_MS } from "../src/component.ts";
import { openAgentMessage } from "../src/e2ee.ts";
import { harness } from "./harness.ts";

const classic = generateHpkeKeyPair(HPKE_CLASSIC);
const openKey = { wkm: "hpke-x25519" as const, secretKey: classic.secretKey };
const cfg: { throwFor?: string; emptyFiles?: boolean; keyThrows?: boolean; failSealTurn?: boolean } = {};
const reports: ZeroAccessSealError[] = [];
const za: ZeroAccessHistory = {
  key: () => {
    if (cfg.keyThrows) throw new Error("KEY-SERVICE-DOWN");
    return { scope: "user:ana", epoch: 1, wkm: "hpke-x25519" as const, publicKey: classic.publicKey };
  },
  onSealError: (e) => void reports.push(e),
  seal: async (o) => {
    const text = typeof o.fields.text === "string" ? o.fields.text : "";
    if (cfg.throwFor !== undefined && text.startsWith(cfg.throwFor)) throw new Error("seal hook broke on this message");
    // A hook that changes the array it was given, then binds what is left (nothing).
    if (cfg.emptyFiles) o.files.length = 0;
    return sealToPublicKey({ doc: o.doc, scope: o.key.scope, epoch: o.key.epoch, wkm: o.key.wkm, publicKey: o.key.publicKey, fields: o.fields, files: o.files });
  },
};
const model = () => mockModel([{ text: "ok" }]);
const bank = new Agent(anyComponents.agent, { name: "bank", model: { provider: "mock", modelId: "mock", stream: (r) => model().stream(r) }, action: "chat:generate", retry: false, zeroAccessHistory: za });
const plain = new Agent(anyComponents.agent, { name: "plain", model: { provider: "mock", modelId: "mock", stream: (r) => model().stream(r) }, action: "chat:generatePlain", retry: false });
const searcher = new Agent(anyComponents.agent, {
  name: "searcher",
  model: { provider: "mock", modelId: "mock", stream: (r) => model().stream(r) },
  action: "chat:generateSearch",
  retry: false,
  zeroAccessHistory: za,
  contextOptions: { searchOtherMessages: { limit: 3 } },
});
// A zero-access Agent whose action dies before it starts the step (every attempt).
const doomed = new Agent(anyComponents.agent, { name: "doomed", model: { provider: "mock", modelId: "mock", stream: (r) => model().stream(r) }, action: "chat:broken", retry: false, zeroAccessHistory: za });
const fns = {
  chat: {
    createThread: mutationGeneric({ args: {}, handler: (ctx: any) => bank.createThread(ctx, { userId: "ana" }) }),
    send: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, a) }),
    answer: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, { threadId: a.threadId }) }),
    saveParts: mutationGeneric({ args: { threadId: v.string(), parts: v.any() }, handler: (ctx: any, a: any) => bank.saveMessage(ctx, a) }),
    savePlain: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => plain.saveMessage(ctx, a) }),
    sendPlain: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => plain.sendMessage(ctx, a) }),
    sendSearch: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => searcher.sendMessage(ctx, a) }),
    sendDoomed: mutationGeneric({ args: { threadId: v.string(), text: v.string() }, handler: (ctx: any, a: any) => doomed.sendMessage(ctx, a) }),
    abortThread: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.abort(ctx, { threadId: a.threadId }) }),
    messages: queryGeneric({ args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs }, handler: (ctx: any, a: any) => bank.listMessages(ctx, a) }),
    generate: bank.action(),
    generatePlain: plain.action(),
    generateSearch: searcher.action(),
    broken: internalActionGeneric({
      args: { messageId: v.string() },
      handler: async () => {
        throw new Error("ACTION-DIES");
      },
    }),
  },
};
function setup() {
  for (const k of Object.keys(cfg)) delete cfg[k as keyof typeof cfg];
  reports.length = 0;
  const h = harness({
    schema: defineSchema({ tables: {} }),
    functions: fns,
    app: defineApp().use(agent),
    jobStates: true,
    beforeMutation: (name) => (cfg.failSealTurn && name.endsWith("lib:sealTurn") ? Promise.reject(new Error("LOST-RPC")) : undefined),
  });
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

describe("r4734133315: a thread-wide abort schedules the action of the Agent that asked for the seal", () => {
  test("a plain Agent's pending row first, a zero-access one after: one job, the zero-access Agent's, and the thread is sealed", async () => {
    const { h, threadId } = setup();
    h.mutate("chat:sendPlain", { threadId, text: "PLAIN-PROMPT" });
    h.mutate("chat:send", { threadId, text: "ZA-PROMPT-SECRET" });
    expect(h.mutate("chat:abortThread", { threadId })).toBe(2);
    // The two generation jobs were cancelled; one recovery job is left, and it is the zero-access Agent's action.
    expect(h.jobs().map((j) => j.fn)).toEqual(["chat:generate"]);
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    expect(count(h, `"status" IN ('pending', 'streaming')`)).toBe(0);
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "ZA-PROMPT-SECRET")).toBe(false);
  });
});

describe("r4734133300: the seal hook gets a copy of the file ids", () => {
  test("a hook that empties the array it gets has its envelope (binding no file) refused; the row stays in clear", async () => {
    const { h, threadId } = setup();
    for (const [i, id] of ["fa", "fb"].entries()) h.sql(`INSERT INTO "_files" ("id","refcount","state","key","token","created_at","updated_at") VALUES ('${id}',0,'ready','k${i}','t',1,1)`);
    h.mutate("chat:saveParts", { threadId, parts: [{ type: "text", text: "WITH-FILES" }, { type: "file", file: "fa", mimeType: "text/plain" }, { type: "file", file: "fb", mimeType: "text/plain" }] });
    cfg.emptyFiles = true;
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    expect(String((r.threw as Error | undefined)?.message)).toContain("zeroAccessHistory.seal must return");
    const user = list(h, threadId).find((m) => m.role === "user");
    expect(user.sealed).toBeUndefined();
    expect(user.text).toBe("WITH-FILES");
    expect(reports.filter((x) => x.reason === "hook").flatMap((x) => x.messageIds)).toContain(user._id);
  });
});

describe("r4734133303: a hook failure is reported even when the batch's sealTurn mutation throws", () => {
  test("after a successful generation the hook's error is the action's; the component's is reported and logged", async () => {
    const { h, threadId } = setup();
    h.mutate("chat:savePlain", { threadId, text: "OLD-ROW" });
    h.mutate("chat:savePlain", { threadId, text: "BROKEN-ROW" });
    cfg.throwFor = "BROKEN-ROW";
    cfg.failSealTurn = true;
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    expect(String((r.threw as Error | undefined)?.message)).toContain("seal hook broke");
    expect(reports.map((x) => x.reason)).toEqual(["hook", "component"]);
    expect(r.logs.some((l) => l.includes("LOST-RPC"))).toBe(true);
    // Nothing was written: the next run (the mutation back) seals all but the broken row.
    delete cfg.failSealTurn;
    h.mutate("chat:send", { threadId, text: "next" });
    await quietly(() => h.tick());
    expect(clearFinished(h)).toBe(1);
    expect(inShard(h, "OLD-ROW")).toBe(false);
  });
});

describe("r4734133311: a step `start` failed is a failed generation, not a no-op", () => {
  test("context search with search off and a key hook that throws: the step fails, the seal error is only logged", async () => {
    const { h, threadId } = setup();
    cfg.keyThrows = true;
    h.mutate("chat:sendSearch", { threadId, text: "where is my order?" });
    const r = await quietly(() => h.tick());
    expect(r.threw).toBeUndefined();
    expect(list(h, threadId).find((m) => m.role === "assistant")).toMatchObject({ status: "failed", error: expect.stringMatching(/full-text search is off/) });
    expect(r.logs.some((l) => l.includes("after a failed generation") && l.includes("KEY-SERVICE-DOWN"))).toBe(true);
    // Once the key service is back, the failed turn is sealed by the next run.
    delete cfg.keyThrows;
    h.mutate("chat:send", { threadId, text: "Q2" });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    expect(clearFinished(h)).toBe(0);
  });
});

describe("advisory (a): a pending step whose generation can never start is expired, its turn sealed", () => {
  test("its job failed after its last attempt: the next run aborts it (RUN_EXPIRED) and seals the turn", async () => {
    const { h, threadId } = setup();
    const { responseId } = h.mutate("chat:sendDoomed", { threadId, text: "DOOMED-PROMPT" }) as { responseId: string };
    expect(String((await quietly(() => h.tick())).threw)).toContain("ACTION-DIES");
    expect(list(h, threadId).find((m) => m._id === responseId).status).toBe("pending");
    h.mutate("chat:send", { threadId, text: "Q2" });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    const dead = list(h, threadId).find((m) => m._id === responseId);
    expect(dead.status).toBe("aborted");
    expect(await openAgentMessage(dead, { key: openKey, scope: "user:ana", shard: "global:main" })).toMatchObject({ error: RUN_EXPIRED });
    expect(count(h, `"status" IN ('pending', 'streaming')`)).toBe(0);
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "DOOMED-PROMPT")).toBe(false);
  });

  test("a job the scheduler no longer knows: left alone until maxRunMs + PENDING_GRACE_MS, then expired; a queued job is never", async () => {
    const { h, threadId } = setup();
    const { responseId } = h.mutate("chat:sendDoomed", { threadId, text: "FORGOTTEN-PROMPT" }) as { responseId: string };
    await quietly(() => h.tick());
    const job = (h.sql(`SELECT "job" FROM "agent$messages" WHERE "status" = 'pending'`)[0] as { job: string }).job;
    h.forgetJob(job);
    h.advance(DEFAULT_MAX_RUN_MS);
    h.mutate("chat:send", { threadId, text: "Q2" });
    await quietly(() => h.tick());
    expect(list(h, threadId).find((m) => m._id === responseId).status).toBe("pending");
    expect(inShard(h, "FORGOTTEN-PROMPT")).toBe(true);
    h.advance(PENDING_GRACE_MS + 1);
    h.mutate("chat:send", { threadId, text: "Q3" });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    expect(list(h, threadId).find((m) => m._id === responseId).status).toBe("aborted");
    expect(clearFinished(h)).toBe(0);
    expect(inShard(h, "FORGOTTEN-PROMPT")).toBe(false);
  });

  test("a step still queued (its job pending), however old, is left to its job", () => {
    const { h, threadId } = setup();
    const { responseId } = h.mutate("chat:send", { threadId, text: "QUEUED" }) as { responseId: string };
    h.advance(DEFAULT_MAX_RUN_MS + PENDING_GRACE_MS + 1);
    expect(h.mutate("@agent/lib:expireRuns", { messageId: responseId, maxRunMs: DEFAULT_MAX_RUN_MS, zeroAccess: true })).toBe(0);
    expect(list(h, threadId).find((m) => m._id === responseId).status).toBe("pending");
  });
});
