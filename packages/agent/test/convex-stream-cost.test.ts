// What a long streamed reply of `/convex` costs: rows and bytes written per delta, and what a subscriber reads and gets.
import { componentsOf, defineApp, defineSchema, mutationGeneric, paginationOptsValidator, queryGeneric, v, type MutationCtx } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { agent, createThread, listStreams, listUIMessages, syncStreams, vStreamArgs, type AgentComponent } from "../src/convex.ts";
import { harness } from "./harness.ts";

const app = defineApp().use(agent);
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
const functions = {
  api: {
    mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }),
    list: queryGeneric({
      args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs },
      handler: (ctx, args) => ({ ...listUIMessages(ctx, c, args), streams: syncStreams(ctx, c, args) }),
    }),
  },
};

/** A reply of `n` deltas of about 60 characters: 4 a second, for `n / 4` seconds. */
function measure(n: number) {
  const h = harness({ schema: defineSchema({ tables: {} }), functions, app });
  const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
  const threadId = run((ctx) => createThread(ctx, c));
  const { streamId } = run((ctx) => ctx.runMutation(c.generations.begin, { threadId, messages: [{ message: { role: "user", content: "go" } }], stream: {} })) as { streamId: string };
  const empty = { numItems: 0, cursor: null };
  // As the hooks ask: from a cursor up to 32 deltas behind.
  const deltasAt = (cursor: number) => h.live("api:list", { threadId, paginationOpts: empty, streamArgs: { kind: "deltas", cursors: [{ streamId, cursor }] } });
  const list = h.live("api:list", { threadId, paginationOpts: empty, streamArgs: { kind: "list", startOrder: 0 } });
  const page = h.live("api:list", { threadId, paginationOpts: { numItems: 10, cursor: null } });
  let deltas = deltasAt(0);
  const sum = { rowsWritten: 0, bytesWritten: 0, reruns: 0, rowsRead: 0, patchBytes: 0, said: 0 };
  const take = () => {
    sum.reruns += deltas.reruns;
    sum.rowsRead += deltas.rowsRead;
    sum.patchBytes += deltas.patches.reduce((x, p) => x + p.bytes, 0);
    deltas.close();
  };
  /** The rows of the chunks as they are stored. */
  const stored = () => new Set(h.sql('SELECT * FROM "agent$streamChunks"').map((row) => Object.values(row).join()));
  let rows = stored();
  for (let i = 0; i < n; i++) {
    const parts = JSON.stringify([{ type: "text-delta", id: "0", delta: "Some words of an answer, the size of a quarter of a second. " }]);
    sum.said += parts.length;
    const before = h.counters.get("api:mutate")!.rowsWritten;
    run((ctx) => ctx.runMutation(c.streams.append, { streamId, start: i, end: i + 1, parts, steps: i ? [] : [0] }));
    sum.rowsWritten += h.counters.get("api:mutate")!.rowsWritten - before;
    const now = stored();
    for (const row of now) if (!rows.has(row)) sum.bytesWritten += row.length;
    rows = now;
    if (i % 32 === 31) {
      take();
      deltas = deltasAt(i + 1);
    }
  }
  take();
  expect(run((ctx) => listStreams(ctx, c, { threadId }))).toHaveLength(1);
  const per = (x: number) => Math.round((x / n) * 100) / 100;
  return { rows: rows.size, perDelta: { said: per(sum.said), rowsWritten: per(sum.rowsWritten), bytesWritten: per(sum.bytesWritten), reruns: per(sum.reruns), rowsRead: per(sum.rowsRead), patchBytes: per(sum.patchBytes) }, idle: { list: list.reruns, page: page.reruns } };
}

it("does not grow with the reply", () => {
  const [short, long] = [measure(80), measure(2000)];
  if (process.env.SHOW_COST) console.log(JSON.stringify({ short, long }, null, 1));
  // One row a delta, and one more for each 8 KB said.
  expect(long.perDelta.rowsWritten).toBeLessThanOrEqual(1.05);
  // Half of a full chunk on average, whatever the length: 8 KB of parts, some 12 KB stored with what each delta adds.
  expect(long.perDelta.bytesWritten).toBeLessThan(7.5 * 1024);
  expect(long.perDelta.bytesWritten).toBeLessThan(short.perDelta.bytesWritten * 1.2);
  // A subscriber runs once per delta, gets what is new, and reads the few rows it needs to find it.
  expect(long.perDelta.reruns).toBeLessThanOrEqual(1);
  expect(long.perDelta.patchBytes).toBeLessThan(long.perDelta.said + 250);
  expect(long.perDelta.rowsRead).toBeLessThan(short.perDelta.rowsRead + 1);
  expect(long.perDelta.rowsRead).toBeLessThan(12);
  // The listing and the pages say nothing new while it is written.
  expect(long.idle).toEqual({ list: 0, page: 0 });
});
