// The public example of @convex-dev/agent 0.7.14 over `/convex` (#239): its threads (./convex-example, unchanged but for
// what the file's header says) and its test, `threads.test.ts` of the same folder and commit (Convex, Inc., Apache License
// 2.0, ./convex-example/LICENSE), over `convexTest`. What `t.run` runs is synchronous.
import { actionGeneric, internalMutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest } from "@freecorps/ember-testing/convex-test";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createThread, listMessages } from "../src/convex.ts";
import { api, components } from "./convex-example/_generated/api.ts";
import app from "./convex-example/ember.config.ts";
import schema from "./convex-example/schema.ts";
import * as threads from "./convex-example/threads.ts";

/** A file of the app in a thread, as the main entry's `Agent` saves one. */
const files = {
  add: actionGeneric({
    args: { threadId: v.string() },
    handler: async (ctx, { threadId }): Promise<void> => {
      const file = await ctx.storage.store(new Blob(["hi"], { type: "text/plain" }));
      await ctx.runMutation(unsafeRef<"mutation">("files:save"), { threadId, file });
    },
  }),
  check: actionGeneric({ args: { threadId: v.string() }, handler: async (ctx, { threadId }): Promise<boolean> => (await threads.authorizeThreadAccess(ctx, threadId, true), true) }),
  save: internalMutationGeneric({
    args: { threadId: v.string(), file: v.string() },
    handler: (ctx, { threadId, file }) => void ctx.runMutation(components.agent.lib.send, { threadId, prompt: { parts: [{ type: "file", file: file as never, mimeType: "text/plain", filename: "a.txt" }] } }),
  }),
};

let t: ReturnType<typeof convexTest>;
beforeEach(() => void (t = convexTest(schema, { threads, files }, { app })));
afterEach(() => t.close());

test("Agent createThread", async () => {
  const threadId = await t.run((ctx) => {
    return createThread(ctx, components.agent, {
      title: "Hello, world!",
    });
  });
  const thread = await t.query(components.agent.threads.getThread, {
    threadId,
  });
  expect(thread).toMatchObject({
    title: "Hello, world!",
  });
});

test("its functions", async () => {
  const first = await t.mutation(api.threads.createNewThread, { title: "a", initialMessage: { role: "user", content: "hi" } });
  await t.mutation(api.threads.createNewThread, {});
  const page = await t.query(api.threads.listThreads, { paginationOpts: { numItems: 10, cursor: null } });
  expect(page.page.map((x) => [x.title, x.userId])).toEqual([[undefined, "test user"], ["a", "test user"]]);
  expect(await t.query(api.threads.getThreadDetails, { threadId: first })).toEqual({ title: "a" });
  const messages = await t.run((ctx) => listMessages(ctx, components.agent, { threadId: first, paginationOpts: { numItems: 10, cursor: null } }));
  expect(messages.page).toMatchObject([{ message: { role: "user", content: "hi" }, userId: "test user" }]);
});

test("authorizeThreadAccess, in an action", async () => {
  const theirs = await t.run((ctx) => createThread(ctx, components.agent, { userId: "somebody else" }));
  const mine = await t.mutation(api.threads.createNewThread, {});
  const check = (threadId: string) => t.action(unsafeRef<"action">("files:check"), { threadId });
  await expect(check(theirs)).rejects.toThrow(/does not match thread user/);
  expect(await check(mine)).toBe(true);
});

test("a file of the app's storage has its URL in a doc, never its id", async () => {
  const threadId = await t.run((ctx) => createThread(ctx, components.agent));
  await t.action(unsafeRef<"action">("files:add"), { threadId });
  const { page } = await t.run((ctx) => listMessages(ctx, components.agent, { threadId, paginationOpts: { numItems: 10, cursor: null } }));
  expect(page).toMatchObject([{ message: { role: "user", content: [{ type: "file", data: expect.stringMatching(/^https?:\/\//), mediaType: "text/plain", filename: "a.txt" }] } }]);
});
