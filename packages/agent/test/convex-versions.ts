// What the queries of a client of `/convex` give after each commit of a reply that streams, on the real engine: for the
// tests of what a reader makes of them.
import { actionGeneric, componentsOf, defineApp, defineSchema, mutationGeneric, type ActionCtx, type MutationCtx } from "@freecorps/ember-server";
import { jsonSchema } from "ai";
import { Agent, agent, createThread, createTool, listMessages, listStreams, mockModel, saveMessage, syncStreams, type AgentComponent, type MessageDoc, type StreamDelta, type StreamMessage, type UIMessage } from "../src/convex.ts";
import { harness } from "./harness.ts";

const app = defineApp().use(agent);
const c: AgentComponent = componentsOf(app).agent;
let op: (ctx: MutationCtx) => unknown;
let act: (ctx: ActionCtx) => Promise<unknown>;
const functions = { api: { mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) }), act: actionGeneric({ args: {}, handler: (ctx) => act(ctx) }) } };
let h: ReturnType<typeof harness>;
/** Called before each write of an action. */
export const on: { write: (name: string) => Promise<void> | undefined } = { write: () => undefined };
/** An empty shard. */
export function fresh() {
  on.write = () => undefined;
  h = harness({ schema: defineSchema({ tables: {} }), functions, app, beforeMutation: (name) => on.write(name) });
}
const run = <R>(f: (ctx: MutationCtx) => R): R => ((op = f), h.mutate("api:mutate", {}) as R);
export const thread = () => run((ctx) => createThread(ctx, c));
/** Saves a prompt; its id. */
export const prompt = (threadId: string, prompt: string) => run((ctx) => saveMessage(ctx, c, { threadId, prompt })).messageId;
/** The rows of the two tables of streams. */
export const left = () => ["streams", "streamChunks"].map((t) => h.sql(`SELECT "_id" FROM "agent$${t}"`).length);

const find = createTool({ description: "f", inputSchema: jsonSchema<{ q: string }>({ type: "object" }), execute: async () => "found" });
export const call = (id: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "find", input: '{"q":"x"}' });
export const said = (text: string) => ({ type: "text" as const, text });
export const TWO_STEPS = [[said("Let me look, now."), call("a")], [said("It is here, and there. Done.")]];
export const botOf = (contentSteps: any[], more: object = {}) => new Agent(c, { name: "bot", languageModel: mockModel({ contentSteps, chunkDelayInMs: 1 }), maxSteps: 5, tools: { find }, ...more });

/** What each query of a client gives after one commit. `docs`: the newest first. */
export type Version = { docs: MessageDoc[]; list: StreamMessage[]; deltas: Map<string, StreamDelta[]> };
const versionOf = (threadId: string): Version =>
  run((ctx) => {
    const list = listStreams(ctx, c, { threadId });
    const said = (streamId: string) => (syncStreams(ctx, c, { threadId, streamArgs: { kind: "deltas", cursors: [{ streamId, cursor: 0 }] } }) as { deltas: StreamDelta[] }).deltas;
    return { docs: listMessages(ctx, c, { threadId, paginationOpts: { numItems: 50, cursor: null } }).page, list, deltas: new Map(list.map((s) => [s.streamId, said(s.streamId)])) };
  });
export const answerOf = (v: Version, cursors: Array<{ streamId: string; cursor: number }>) => ({ deltas: cursors.flatMap((x) => (v.deltas.get(x.streamId) ?? []).filter((d) => d.end > x.cursor)) });

/** Runs `f` as an action: the versions of the thread, one after each of its writes. */
export async function record(threadId: string, f: (ctx: ActionCtx) => Promise<unknown>): Promise<Version[]> {
  const versions: Version[] = [];
  on.write = () => void versions.push(versionOf(threadId));
  act = f;
  await h.runAction("api:act", {});
  on.write = () => undefined;
  versions.push(versionOf(threadId));
  return versions;
}

/** Of each reply of the thread, by its order, all that a client shows of it. */
export function replies(ui: UIMessage[]) {
  const out: Record<number, { messages: number; text: string; calls: string[]; results: number }> = {};
  for (const m of ui) {
    if (m.role !== "assistant") continue;
    const r = (out[m.order] ??= { messages: 0, text: "", calls: [], results: 0 });
    const tools = m.parts.filter((p) => "toolCallId" in p);
    r.messages++;
    r.text += m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    r.calls.push(...tools.map((p) => p.toolCallId));
    r.results += tools.filter((p) => p.state === "output-available").length;
  }
  return out;
}
