// Going back from `/convex` to the main entry, or to a release without `/convex` (#239): the same tables but one, which
// stays (`packages/cli/test/schema-fingerprints.test.ts` holds the main entry's). And forward again.
import { componentsOf, defineApp, defineSchema, mutationGeneric, unsafeRef, type MutationCtx } from "@freecorps/ember-server";
import { expect, test } from "vitest";
import * as convex from "../src/convex.ts";
import { Agent, agent, mockModel, type AgentComponentApi } from "../src/index.ts";
import { harness } from "./harness.ts";

const c = componentsOf(defineApp().use(convex.agent)).agent;
const main = new Agent(c as unknown as AgentComponentApi, { name: "main", model: mockModel([]), action: unsafeRef("api:generate") as never });
const all = { numItems: 100, cursor: null };

let op: (ctx: MutationCtx) => unknown;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }) } };
type Driver = ReturnType<typeof harness>["driver"];
/** A shard with either entry's component; `driver`: the one another release left. */
function open(component: typeof agent | typeof convex.agent, driver?: Driver) {
  const h = harness({ schema: defineSchema({ tables: {} }), functions, app: defineApp().use(component as typeof agent), ...(driver ? { driver } : {}) });
  const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
  return { ...h, run, list: (threadId: string) => run((ctx) => convex.listMessages(ctx, c, { threadId, paginationOpts: all }).page), details: () => h.sql(`SELECT * FROM "agent$messageDetails"`).length };
}
const image = (n: number): convex.Message => ({ role: "user", content: [{ type: "text", text: `t${n}` }, { type: "image", image: `https://x.test/${n}.png` }] });

test("back to the main entry and forward: every message is whole, with no index to wait for", async () => {
  const before = open(convex.agent);
  const [kept, gone] = before.run((ctx) => [1, 2].map((n) => {
    const threadId = convex.createThread(ctx, c, { userId: "u" });
    convex.saveMessages(ctx, c, { threadId, messages: [image(n), { role: "assistant", content: `r${n}` }] });
    return threadId;
  })) as [string, string];
  const docs = before.list(kept);

  const back = open(agent, before.driver);
  expect(back.run((ctx) => main.listMessages(ctx, { threadId: kept, paginationOpts: all })).page.map((m) => [m.role, m.text, m.parts.length])).toEqual([["assistant", "r1", 1], ["user", "t1", 1]]);
  back.run((ctx) => main.saveMessage(ctx, { threadId: kept, text: "while away" }));
  // This release does not know the details of what it deletes.
  back.run((ctx) => main.deleteThread(ctx, gone));
  await back.tick();
  expect(back.details()).toBe(4);

  // No backfill ran here: a read of an index not ready would throw `IndexNotReady`.
  const forward = open(convex.agent, before.driver);
  expect(forward.list(kept)).toEqual([expect.objectContaining({ message: { role: "user", content: "while away" } }), ...docs]);
  expect(forward.list(gone)).toEqual([]);
  forward.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await forward.tick();
  expect(forward.details()).toBe(2);
  expect(forward.list(kept).slice(1)).toEqual(docs);
});

test("purgeOrphans goes through a shard in jobs, and misses none", async () => {
  const h = open(convex.agent);
  const threadId = h.run((ctx) => convex.createThread(ctx, c));
  const ids: string[] = [];
  for (let k = 0; k < 5; k++) ids.push(...h.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: Array.from({ length: 90 }, (_, i) => image(i)) }).messages.map((m) => m._id)));
  // Every other message gone as a component that knows no details deletes it.
  h.sql(`DELETE FROM "agent$messages" WHERE "_rowid" % 2 = 0`);
  const left = h.sql(`SELECT count(*) AS n FROM "agent$messages"`)[0]!.n;
  h.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  expect(h.jobs()).toHaveLength(1);
  await h.tick();
  expect(h.details()).toBe(Number(left));
  expect(ids.length).toBeGreaterThan(Number(left));
});

// A page of small details whose messages are large, and one of large details: neither fits in a transaction.
test.each<[string, (i: number) => convex.Message]>([
  ["messages", (i) => ({ role: "user", content: [{ type: "text", text: "y".repeat(900_000), providerOptions: { p: { i } } }] })],
  ["details", (i) => ({ role: "user", content: [{ type: "image", image: `${i}${"x".repeat(1_500_000)}` }] })],
])("purgeOrphans within the read budget: large %s", async (_, message) => {
  const h = open(convex.agent);
  const threadId = h.run((ctx) => convex.createThread(ctx, c));
  for (let i = 0; i < 24; i++) h.run((ctx) => convex.saveMessages(ctx, c, { threadId, messages: [message(i)] }));
  h.sql(`DELETE FROM "agent$messages" WHERE "order" % 3 = 0`);
  h.run((ctx) => ctx.runMutation(c.messages.purgeOrphans, {}));
  await h.tick();
  expect(h.details()).toBe(16);
  expect(h.sql(`SELECT count(*) AS n FROM "agent$messages"`)[0]!.n).toBe(16);
});
