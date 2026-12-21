// The agent's reads of many messages within the transaction's `bytesRead` limit (#236: 16 MiB by default, a message up
// to the 2 MiB document limit). A thread of large messages gives shorter pages, context windows, search results and
// delete batches; nothing fails with `TooManyBytesRead`, and paging still reaches every message exactly once.
import { beforeEach, describe, expect, test } from "vitest";
import { mockModel } from "../src/index.ts";
import { app, functions, models, schema } from "./app.ts";
import { harness } from "./harness.ts";

const MiB = 1024 * 1024;
const setup = (limits?: Record<string, number>) => harness({ schema, functions, app, ...(limits ? { limits } : {}) });
type H = ReturnType<typeof setup>;
type Page = { page: Array<{ _id: string; text: string; order: number }>; isDone: boolean; continueCursor: string };

/** A saved message of ~0.9 MB of text: its row holds it twice (`text` and its part), ~1.8 MB stored. */
const big = (i: number) => `msg-${i} needle ${"x".repeat(900_000)}`;
const count = (h: H, table: string) => Number(h.sql(`SELECT COUNT(*) AS n FROM "${table}"`)[0]!.n);

/** Every page of a thread, newest first, following `continueCursor` until `isDone`. */
function pages(h: H, threadId: string, numItems: number): Page[] {
  const out: Page[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const p = h.query("chat:messages", { threadId, paginationOpts: { numItems, cursor } }) as Page;
    out.push(p);
    if (p.isDone) return out;
    cursor = p.continueCursor;
  }
  throw new Error("pages: no end");
}

beforeEach(() => {
  models.current = mockModel([{ text: "hello" }]);
});

describe("agent: reads within the bytes read limit (#236)", () => {
  test("listMessages pages a thread of large messages to the end: every message once, in order, across short pages", () => {
    const h = setup();
    const threadId = h.mutate("chat:createThread", { userId: "ana" }) as string;
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((h.mutate("chat:save", { threadId, text: big(i) }) as { messageId: string }).messageId);
    // ~45 MB in the thread: one page of 50 would read it all.
    const all = pages(h, threadId, 50);
    expect(all.length).toBeGreaterThan(2);
    for (const p of all.slice(0, -1)) {
      expect(p.page.length).toBeGreaterThan(0);
      expect(p.page.length).toBeLessThan(50);
      expect(p.isDone).toBe(false);
    }
    const seen = all.flatMap((p) => p.page.map((m) => m._id));
    expect(seen).toEqual([...ids].reverse());
    expect(all.flatMap((p) => p.page.map((m) => m.text.split(" ")[0]))).toEqual(ids.map((_, i) => `msg-${i}`).reverse());
  });

  test("a lower project limit gives smaller pages, still to the end", () => {
    const h = setup({ bytesRead: 4 * MiB });
    const threadId = h.mutate("chat:createThread", { userId: "ana" }) as string;
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((h.mutate("chat:save", { threadId, text: big(i) }) as { messageId: string }).messageId);
    const all = pages(h, threadId, 50);
    expect(all.flatMap((p) => p.page.map((m) => m._id))).toEqual([...ids].reverse());
    // 4 MiB holds two of these messages.
    expect(Math.max(...all.map((p) => p.page.length))).toBe(2);
  });

  test("small messages: the page is full, in one read, as before", () => {
    const h = setup();
    const threadId = h.mutate("chat:createThread", { userId: "ana" }) as string;
    for (let i = 0; i < 60; i++) h.mutate("chat:save", { threadId, text: `small ${i}` });
    const run = h.engine.runQuery("chat:messages", { threadId, paginationOpts: { numItems: 50, cursor: null } }) as { value: Page; usage: { databaseQueries: number; documentsRead: number } };
    // One paginate: one query, its 50 messages and the look-ahead.
    expect(run.usage.databaseQueries).toBe(1);
    expect(run.usage.documentsRead).toBe(51);
    const first = run.value;
    expect(first.page.length).toBe(50);
    expect(first.isDone).toBe(false);
    const rest = h.query("chat:messages", { threadId, paginationOpts: { numItems: 50, cursor: first.continueCursor } }) as Page;
    expect(rest.page.length).toBe(10);
    expect(rest.isDone).toBe(true);
  });

  test("searchMessages returns fewer large hits, best first, instead of failing", () => {
    const h = setup();
    const threadId = h.mutate("chat:createThread", { userId: "ana" }) as string;
    for (let i = 0; i < 12; i++) h.mutate("chat:save", { threadId, text: big(i) });
    // 10 hits (the default limit) of ~1.8 MB: ~18 MB.
    const hits = h.query("chat:search", { threadId, text: "needle" }) as unknown[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThan(10);
  });

  test("a generation after large messages gets a shorter context window, and succeeds", async () => {
    const h = setup();
    const threadId = h.mutate("chat:createThread", { userId: "ana" }) as string;
    // recentMessages 6: the window reads up to 12 earlier messages (~22 MB of these).
    for (let i = 0; i < 12; i++) h.mutate("chat:save", { threadId, text: big(i) });
    const m = mockModel([{ text: "hello" }]);
    models.current = m;
    h.mutate("chat:send", { threadId, text: "and now?" });
    await h.tick();
    const newest = (h.query("chat:messages", { threadId, paginationOpts: { numItems: 1, cursor: null } }) as Page).page[0] as unknown as { status: string; text: string };
    expect(newest).toMatchObject({ status: "success", text: "hello" });
    const context = m.requests[0]!.messages.filter((x: { role: string }) => x.role !== "system");
    expect(context.length).toBeGreaterThan(1);
    expect(context.length).toBeLessThan(7);
  });

  test("deleteThread of large messages goes on over batches until the thread is gone", async () => {
    const h = setup();
    const threadId = h.mutate("chat:createThread", { userId: "ana" }) as string;
    for (let i = 0; i < 20; i++) h.mutate("chat:save", { threadId, text: big(i) });
    expect(h.mutate("chat:remove", { threadId })).toBe(true);
    await h.tick();
    expect(count(h, "agent$messages")).toBe(0);
    expect(count(h, "agent$threads")).toBe(0);
  });
});
