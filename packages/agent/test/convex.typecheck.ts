// Types of `/convex` (compiled by `tsc -b`, never run): what a Convex app writes has the types it expects.
import { componentsOf, defineApp, type ActionCtx, type MutationCtx, type PaginationResult, type QueryCtx } from "@freecorps/ember-server";
import type { ModelMessage, UIMessage as AIUIMessage } from "ai";
import { agent, createThread, docsToModelMessages, getThreadMetadata, listMessages, listUIMessages, saveMessage, saveMessages, toModelMessage, toUIMessages, type AgentComponent, type Message, type MessageDoc, type ThreadDoc, type UIMessage } from "../src/convex.ts";
import { agent as main } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const is = <T extends true>(..._: T[]) => {};

declare const q: QueryCtx;
declare const m: MutationCtx;
declare const a: ActionCtx;
declare const given: ModelMessage;
declare const stored: Message;
const c = componentsOf(defineApp().use(agent)).agent;

// A value in a query or a mutation, a Promise in an action.
const id = createThread(m, c, { userId: null, title: undefined });
const later = createThread(a, c);
const thread = getThreadMetadata(q, c, { threadId: "t" });
const page = listMessages(q, c, { threadId: "t", paginationOpts: { numItems: 1, cursor: null }, statuses: ["success"] });
is<Equal<typeof id, string>>();
is<Equal<typeof later, Promise<string>>>();
is<Equal<typeof thread, ThreadDoc>>();
is<Equal<typeof page, PaginationResult<MessageDoc>>>();
is<Equal<ReturnType<typeof toModelMessage>, ModelMessage>>();

// Messages of the AI SDK and stored ones, together.
const { messages } = saveMessages(m, c, { threadId: id, messages: [given, stored, { role: "user", content: "x" }], metadata: [{}, { model: "m", usage: { totalTokens: 1 } }] });
is<Equal<typeof messages, MessageDoc[]>>();
const { messageId, message } = saveMessage(m, c, { threadId: id, prompt: "x", promptMessageId: undefined });
is<Equal<typeof messageId, string>>();
is<Equal<typeof message, MessageDoc>>();
docsToModelMessages(messages) satisfies ModelMessage[];

// @ts-expect-error a query does not write
createThread(q, c);
// @ts-expect-error a prompt or a message
saveMessage(m, c, { threadId: id });
// @ts-expect-error a pending message is a generation's
saveMessage(m, c, { threadId: id, prompt: "x", metadata: { status: "pending" } });
// @ts-expect-error refused at runtime too
saveMessage(m, c, { threadId: id, prompt: "x", idempotencyKey: "k" });
// @ts-expect-error the main entry's component has none of these functions
componentsOf(defineApp().use(main)).agent satisfies AgentComponent;

// UI messages: the AI SDK's, with the app's own tools and metadata.
type Tools = { find: { input: { q: string }; output: number } };
const ui = toUIMessages<{ n: number }, never, Tools>([]);
is<Equal<typeof ui, UIMessage<{ n: number }, never, Tools>[]>>();
ui satisfies AIUIMessage<{ n: number }, never, Tools>[];
const uiPage = listUIMessages(q, c, { threadId: "t", paginationOpts: { numItems: 1, cursor: null } });
is<Equal<typeof uiPage, PaginationResult<UIMessage>>>();
