// zeroAccessHistory, #203 (PR 8 follow-up): the sealer's skip list was per call and capped at 50 (`SEAL_SKIP`), so
// while the seal hook kept failing on 51+ newer messages, every call stopped before the older sealable ones and they
// stayed in clear for as long as the hook failed. Now `Agent.sealTurn` moves a cursor (`turnToSeal({ beforeOrder })`,
// a range of `by_thread_seal`, no new index) past the turns it went through, and a call that runs out of rounds with
// failures behind it stores the cursor on the thread (`threads.sealResume`, in `_json`): the next call resumes there,
// reaches the oldest turn, clears it and goes on from the top.
import { anyComponents, defineApp, defineSchema, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import { describe, expect, test } from "vitest";
import { Agent, agent, mockModel, type ZeroAccessHistory } from "../src/index.ts";
import { harness } from "./harness.ts";

const classic = generateHpkeKeyPair(HPKE_CLASSIC);
const cfg: { failing: boolean } = { failing: true };
let hookCalls = 0;
const za: ZeroAccessHistory = {
  key: () => ({ scope: "user:ana", epoch: 1, wkm: "hpke-x25519" as const, publicKey: classic.publicKey }),
  onSealError: () => {},
  seal: async (o) => {
    hookCalls++;
    const text = typeof o.fields.text === "string" ? o.fields.text : "";
    if (cfg.failing && text.startsWith("BROKEN-")) throw new Error("seal hook broke on this message");
    return sealToPublicKey({ doc: o.doc, scope: o.key.scope, epoch: o.key.epoch, wkm: o.key.wkm, publicKey: o.key.publicKey, fields: o.fields, files: o.files });
  },
};
const bank = new Agent(anyComponents.agent, { name: "bank", model: { provider: "mock", modelId: "mock", stream: (r) => mockModel([{ text: "ok" }]).stream(r) }, action: "chat:generate", retry: false, zeroAccessHistory: za });
const fns = {
  chat: {
    createThread: mutationGeneric({ args: {}, handler: (ctx: any) => bank.createThread(ctx, { userId: "ana" }) }),
    answer: mutationGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => bank.sendMessage(ctx, { threadId: a.threadId }) }),
    save: mutationGeneric({ args: { threadId: v.string(), texts: v.array(v.string()) }, handler: (ctx: any, a: any) => a.texts.forEach((text: string) => bank.saveMessage(ctx, { threadId: a.threadId, text })) }),
    resume: queryGeneric({ args: { threadId: v.string() }, handler: (ctx: any, a: any) => ctx.runQuery(anyComponents.agent.lib.getThread, { threadId: a.threadId }) }),
    setResume: mutationGeneric({ args: { threadId: v.string(), order: v.number() }, handler: (ctx: any, a: any) => ctx.runMutation(anyComponents.agent.lib.setSealResume, { threadId: a.threadId, order: a.order }) }),
    peek: queryGeneric({ args: { messageId: v.string(), beforeOrder: v.optional(v.number()) }, handler: (ctx: any, a: any) => ctx.runQuery(anyComponents.agent.lib.turnToSeal, a) }),
    generate: bank.action(),
  },
};
function setup() {
  cfg.failing = true;
  hookCalls = 0;
  const h = harness({ schema: defineSchema({ tables: {} }), functions: fns, app: defineApp().use(agent) });
  return { h, threadId: h.mutate("chat:createThread", {}) as string };
}
type H = ReturnType<typeof setup>["h"];
const count = (h: H, where: string) => Number((h.sql(`SELECT count(*) AS n FROM "agent$messages" WHERE ${where}`)[0] as { n: number }).n);
const clearOld = (h: H) => count(h, `"sealedAt" IS NULL AND "text" LIKE 'OLD-%'`);
const clearBroken = (h: H) => count(h, `"sealedAt" IS NULL AND "text" LIKE 'BROKEN-%'`);
const resumeOf = (h: H, threadId: string) => {
  const row = h.sql(`SELECT "_json" FROM "agent$threads" WHERE "_id" = '${threadId}'`)[0] as { _json: string };
  return (JSON.parse(row._json) as { sealResume?: { order: number } }).sealResume;
};
async function quietly<T>(f: () => Promise<T>): Promise<{ threw?: unknown }> {
  const log = console.error;
  console.error = () => {};
  try {
    await f();
    return {};
  } catch (threw) {
    return { threw };
  } finally {
    console.error = log;
  }
}
/** `n` saved messages, each its own turn (`saveMessage`), in chunks (one mutation per chunk). */
function save(h: H, threadId: string, prefix: string, n: number) {
  for (let i = 0; i < n; i += 100) h.mutate("chat:save", { threadId, texts: Array.from({ length: Math.min(100, n - i) }, (_, j) => `${prefix}${i + j}`) });
}

describe("#203: persistent seal-hook failures on newer messages never starve older sealable ones", () => {
  test("60 failing newer messages: the older ones behind them are sealed in the same call", async () => {
    const { h, threadId } = setup();
    save(h, threadId, "OLD-", 10);
    save(h, threadId, "BROKEN-", 60);
    h.mutate("chat:answer", { threadId });
    const r = await quietly(() => h.tick());
    // The hook's error is still the action's (the app sees its hook fail), and the failing rows stay in clear.
    expect(String((r.threw as Error | undefined)?.message)).toContain("seal hook broke");
    expect(clearBroken(h)).toBe(60);
    expect(clearOld(h)).toBe(0);
    // Each failing message was given to the hook once: the cursor passed them, they were not re-read and retried.
    expect(hookCalls).toBe(60 + 10 + 1);
    expect(resumeOf(h, threadId)).toBeUndefined();
  });

  test("1,050 failing newer messages (past one call's 20 batches): the cursor is stored, the next call reaches the older ones, then clears it", async () => {
    const { h, threadId } = setup();
    save(h, threadId, "OLD-", 5);
    save(h, threadId, "BROKEN-", 1_050);
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    // One call: 20 batches of 50, all of them failing but the response: it stopped above the old ones and kept where.
    expect(clearOld(h)).toBe(5);
    const stored = resumeOf(h, threadId);
    expect(stored?.order).toBeGreaterThan(5);
    // The thread's public shape does not carry it.
    expect(h.query("chat:resume", { threadId })).not.toHaveProperty("sealResume");
    // The next call (another turn of the thread) resumes there: the older messages are sealed, the stored cursor is
    // cleared once the pass reaches the oldest turn, and the newer turns are then sealed from the top.
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    expect(clearOld(h)).toBe(0);
    expect(clearBroken(h)).toBe(1_050);
    // The hook recovers: the failing ones are sealed over the next calls (from the top: no cursor left behind).
    cfg.failing = false;
    for (let i = 0; i < 3 && clearBroken(h) > 0; i++) {
      h.mutate("chat:answer", { threadId });
      expect((await quietly(() => h.tick())).threw).toBeUndefined();
    }
    expect(clearBroken(h)).toBe(0);
    expect(count(h, `"sealedAt" IS NULL AND "status" IN ('success', 'failed', 'aborted')`)).toBeLessThanOrEqual(1);
    expect(resumeOf(h, threadId)).toBeUndefined();
  }, 120_000);

  test("1,050 sealable messages and no failure (past one call's 20 batches): the cursor is stored, the next call goes on below it", async () => {
    const { h, threadId } = setup();
    save(h, threadId, "OLD-", 1_050);
    // `turnToSeal({ beforeOrder })` with no running message: only the turns below it, newest first, `more` past a batch.
    const rows = h.sql(`SELECT "_id", "order" FROM "agent$messages" ORDER BY "order"`) as Array<{ _id: string; order: number }>;
    const peek = h.query("chat:peek", { messageId: rows[0]!._id, beforeOrder: rows[10]!.order }) as { messages: Array<{ order: number }>; more: boolean; from?: number };
    expect(peek.messages.map((m) => m.order)).toEqual(rows.slice(0, 10).map((r) => r.order).reverse());
    expect([peek.more, peek.from]).toEqual([false, rows[10]!.order]);
    const page = h.query("chat:peek", { messageId: rows[0]!._id, beforeOrder: rows[200]!.order }) as { messages: Array<{ order: number }>; more: boolean };
    expect([page.messages.length, page.more, page.messages[0]!.order]).toEqual([50, true, rows[199]!.order]);

    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    // One call: 20 batches of 50 from the top; the call ran out of rounds with sealable turns left, and kept where.
    expect(clearOld(h)).toBeGreaterThan(0);
    const stored = resumeOf(h, threadId);
    expect(stored?.order).toBeGreaterThan(0);
    const left = clearOld(h);
    // The next call resumes there (not from the top, already sealed): the rest is sealed and the cursor cleared.
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    expect(left).toBeLessThan(1_000);
    expect(clearOld(h)).toBe(0);
    expect(resumeOf(h, threadId)).toBeUndefined();
    expect(count(h, `"sealedAt" IS NULL AND "status" IN ('success', 'failed', 'aborted')`)).toBeLessThanOrEqual(1);
  }, 120_000);
});

describe("#207 (Mira): a batch that moves nothing does not store the cursor past its turns", () => {
  test("every turn of the first batch changed before `sealTurn`: no resume point below them, the next call seals them", async () => {
    cfg.failing = true;
    hookCalls = 0;
    let stale = true;
    const h = harness({
      schema: defineSchema({ tables: {} }),
      functions: fns,
      app: defineApp().use(agent),
      // The first `sealTurn` sees every item changed meanwhile (its hash no longer the row's): sealed 0, dropped 0.
      beforeMutation: (name, args) => {
        if (stale && name.endsWith("sealTurn")) {
          stale = false;
          for (const it of (args as { items: Array<{ hash: string }> }).items) it.hash = "changed-meanwhile";
        }
        return undefined;
      },
    });
    const threadId = h.mutate("chat:createThread", {}) as string;
    save(h, threadId, "OLD-", 120);
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    // The first batch (the newest 50 turns, `more` below them) moved nothing: the call stopped without storing a
    // cursor below those turns, which are still in clear.
    expect(stale).toBe(false);
    expect(resumeOf(h, threadId)).toBeUndefined();
    expect(clearOld(h)).toBe(120);
    // The next call starts from the top again: every turn is sealed.
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    expect(clearOld(h)).toBe(0);
    expect(resumeOf(h, threadId)).toBeUndefined();
  });
});

describe("#207 (CodeRabbit): newly completed turns are sealed immediately even when a historical sealResume cursor is saved", () => {
  test("a large sealable backlog stores sealResume; the next turn's messages are sealed immediately while the historical cursor advances", async () => {
    const { h, threadId } = setup();
    // 2,200 sealable historical messages: takes 3 calls (20 batches * 50 = 1,000 per call).
    save(h, threadId, "OLD-", 2_200);
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    const afterFirst = resumeOf(h, threadId);
    expect(afterFirst?.order).toBeGreaterThan(1_000);
    expect(clearOld(h)).toBeGreaterThan(1_000);

    // A new turn completes while a historical `sealResume` is stored: its message must be sealed immediately (not left
    // in clear above the historical cursor), AND the historical cursor must advance downward on the same call.
    const { responseId: msgId } = h.mutate("chat:answer", { threadId }) as { responseId: string };
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    const row = h.sql(`SELECT "sealedAt", "text" FROM "agent$messages" WHERE "_id" = '${msgId}'`)[0] as { sealedAt: number | null; text: string };
    expect(row.sealedAt).not.toBeNull();
    expect(row.text).toBe("");
    const afterSecond = resumeOf(h, threadId);
    expect(afterSecond?.order).toBeDefined();
    expect(afterSecond!.order).toBeLessThan(afterFirst!.order);

    // Third call finishes the historical backlog and clears `sealResume`.
    const { responseId: msgId3 } = h.mutate("chat:answer", { threadId }) as { responseId: string };
    expect((await quietly(() => h.tick())).threw).toBeUndefined();
    const row3 = h.sql(`SELECT "sealedAt" FROM "agent$messages" WHERE "_id" = '${msgId3}'`)[0] as { sealedAt: number | null };
    expect(row3.sealedAt).not.toBeNull();
    expect(clearOld(h)).toBe(0);
    expect(resumeOf(h, threadId)).toBeUndefined();
  }, 120_000);

  test("a stored point with nothing left below it is cleared, so the next call scans down past the failing turns (keeping it would skip the turns above it forever) (#207)", async () => {
    const { h, threadId } = setup();
    save(h, threadId, "OLD-", 1);
    const [first] = h.sql(`SELECT "order" FROM "agent$messages" ORDER BY "order" LIMIT 1`) as Array<{ order: number }>;
    save(h, threadId, "OLD-MID-", 5);
    save(h, threadId, "BROKEN-", 60);
    // A stored point at the oldest turn: nothing unsealed lies below it.
    h.mutate("chat:setResume", { threadId, order: first!.order });
    // Call 1: the top batch fails (60 broken messages), so it jumps to the stored point; nothing below it: cleared.
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    expect(resumeOf(h, threadId)).toBeUndefined();
    expect(clearOld(h)).toBe(6);
    // Call 2: no point to jump to, so the scan goes on below the failing turns and seals the older ones.
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    expect(clearOld(h)).toBe(0);
    expect(clearBroken(h)).toBe(60);
  }, 120_000);

  test("with a failing backlog and saved sealResume, a new turn is still sealed immediately while the historical cursor advances", async () => {
    const { h, threadId } = setup();
    save(h, threadId, "OLD-", 5);
    save(h, threadId, "BROKEN-", 2_100);
    h.mutate("chat:answer", { threadId });
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    const afterFirst = resumeOf(h, threadId);
    expect(afterFirst?.order).toBeGreaterThan(1_000);

    // Call 2: seals the new turn immediately, then jumps to `sealResume` and advances it downward.
    const { responseId: msgId2 } = h.mutate("chat:answer", { threadId }) as { responseId: string };
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    const row2 = h.sql(`SELECT "sealedAt", "text" FROM "agent$messages" WHERE "_id" = '${msgId2}'`)[0] as { sealedAt: number | null; text: string };
    expect(row2.sealedAt).not.toBeNull();
    expect(row2.text).toBe("");
    const afterSecond = resumeOf(h, threadId);
    expect(afterSecond?.order).toBeDefined();
    expect(afterSecond!.order).toBeLessThan(afterFirst!.order);

    // Call 3: seals the new turn immediately, reaches OLD-*, seals all 5, and clears `sealResume`.
    const { responseId: msgId3 } = h.mutate("chat:answer", { threadId }) as { responseId: string };
    expect((await quietly(() => h.tick())).threw).toBeDefined();
    const row3 = h.sql(`SELECT "sealedAt" FROM "agent$messages" WHERE "_id" = '${msgId3}'`)[0] as { sealedAt: number | null };
    expect(row3.sealedAt).not.toBeNull();
    expect(clearOld(h)).toBe(0);
    expect(resumeOf(h, threadId)).toBeUndefined();
  }, 120_000);
});
