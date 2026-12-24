// What a generation of `/convex` gives its model: the thread's last messages, what a search finds, the prompt and what
// already answers it, as `@convex-dev/agent` 0.7.14 puts them together. In an action.
import { EmberError } from "@freecorps/ember-server";
import type { ModelMessage } from "ai";
import type { AgentComponent } from "./component.ts";
import { defined, type ReadsCtx } from "./client.ts";
import { docsToModelMessages, extractText, sorted, toModelMessage, type AnyMessage } from "./content.ts";
import type { Message, MessageDoc } from "./validators.ts";

export type ContextOptions = {
  /** Leaves tool calls and their results out, but for those of the order that is being answered. */
  excludeToolMessages?: boolean | undefined;
  /** How many of the last messages (100). The order the oldest of them is in comes whole, or not at all. */
  recentMessages?: number | undefined;
  /**
   * Messages found by their text too (`{ config: { search: true } }` of the install). `vectorSearch` is refused;
   * `messageRange` and `vectorScoreThreshold` are of a vector search only, as in Convex.
   */
  searchOptions?: { limit: number; textSearch?: boolean | undefined; vectorSearch?: boolean | undefined; vectorScoreThreshold?: number | undefined; messageRange?: { before: number; after: number } | undefined } | undefined;
  /** Searches the user's other threads as well. */
  searchOtherThreads?: boolean | undefined;
};
export type ContextHandlerArgs = {
  /** All of them, in the order they have without a handler. */
  allMessages: ModelMessage[];
  search: ModelMessage[];
  recent: ModelMessage[];
  inputMessages: ModelMessage[];
  inputPrompt: ModelMessage[];
  /** What already answers the prompt. */
  existingResponses: ModelMessage[];
  userId: string | undefined;
  threadId: string | undefined;
};

const RECENT = 100;
/** How much of an old order that the window splits is read to have it whole. */
const REST_OF_ORDER = 1000;

const refused = (what: string) => new EmberError("ValidationError", `agent: ${what} is not supported by @freecorps/ember-agent/convex`);
const partsOf = (d: MessageDoc) => (typeof d.message?.content === "string" ? [] : ((d.message?.content ?? []) as Array<{ type: string; toolCallId?: string }>));

/** `docs` without the tool calls that have no result, and the results that have no call. */
export function filterOutOrphanedToolMessages(docs: MessageDoc[]): MessageDoc[] {
  const ids = (type: string) => new Set(docs.flatMap((d) => partsOf(d).flatMap((p) => (p.type === type ? [p.toolCallId] : []))));
  const calls = ids("tool-call");
  const results = ids("tool-result");
  return docs.flatMap((d) => {
    const parts = partsOf(d);
    const kept = parts.filter((p) => (p.type === "tool-call" ? results.has(p.toolCallId) : p.type !== "tool-result" || calls.has(p.toolCallId)));
    if (kept.length === parts.length) return [d];
    return kept.length ? [{ ...d, message: { ...d.message, content: kept } as Message }] : [];
  });
}

type Asked = { userId: string | undefined; threadId: string | undefined; targetMessageId?: string | undefined; searchText?: string | undefined; contextOptions: ContextOptions };

async function recentMessages(ctx: ReadsCtx, component: AgentComponent, { threadId, userId, targetMessageId, contextOptions: o }: Asked): Promise<MessageDoc[]> {
  const window = o.recentMessages ?? RECENT;
  const byId = async (where: object) => ((await ctx.runQuery(component.messages.getMessagesByIds as never, { messageIds: [targetMessageId], forModel: true, ...where } as never)) as Array<MessageDoc | null>)[0];
  if (!threadId) {
    // Without a thread, only the prompt itself, if it is the user's.
    const target = targetMessageId && userId ? await byId({ userId }) : null;
    return target?.status === "success" ? [target] : [];
  }
  if (window <= 0 && !targetMessageId) return [];
  const docs: MessageDoc[] = [];
  let cursor: string | null = null;
  let isDone = false;
  const more = async (numItems: number) => {
    const r = (await ctx.runQuery(component.messages.listMessagesByThreadId as never, defined({ threadId, order: "desc", statuses: ["success"], excludeToolMessages: o.excludeToolMessages, upToAndIncludingMessageId: targetMessageId, forModel: true, paginationOpts: { numItems, cursor } }))) as { page: MessageDoc[]; isDone: boolean; continueCursor: string };
    docs.push(...r.page);
    ({ isDone, continueCursor: cursor } = r);
  };
  const size = Math.max(window, 1);
  while (!isDone && docs.length < size) await more(size - docs.length);
  const oldest = docs.at(-1);
  if (oldest && oldest.stepOrder > 0 && !isDone) {
    // The order being answered is read whole, however long.
    const answered = targetMessageId !== undefined && docs[0]!.order === oldest.order && (docs.find((d) => d._id === targetMessageId) ?? (await byId({ threadId })))?.order === oldest.order;
    for (let read = 0; !isDone && docs.at(-1)!.order === oldest.order && docs.at(-1)!.stepOrder > 0 && (answered || read < REST_OF_ORDER); read += REST_OF_ORDER) await more(Math.min(docs.at(-1)!.stepOrder, REST_OF_ORDER));
  }
  // Only the order the window had begun.
  let kept = sorted(docs.filter((d) => d.order >= (oldest?.order ?? 0)));
  if (kept[0] && kept[0].stepOrder > 0) kept = kept.filter((d) => d.order !== kept[0]!.order);
  return window <= 0 && !kept.some((d) => d._id === targetMessageId) ? [] : kept;
}

/** The last messages of a thread, and those a search finds before them. */
async function contextDocs(ctx: ReadsCtx, component: AgentComponent, asked: Asked): Promise<{ recent: MessageDoc[]; search: MessageDoc[] }> {
  const { userId, threadId, targetMessageId, contextOptions: o } = asked;
  if (!userId && !threadId) throw new EmberError("ValidationError", "agent: specify userId or threadId");
  if (o.searchOptions?.vectorSearch) throw refused("searchOptions.vectorSearch");
  const kept = await recentMessages(ctx, component, asked);
  const recent = filterOutOrphanedToolMessages(kept);
  if (!o.searchOptions?.textSearch || !o.searchOptions.limit) return { recent, search: [] };
  let text = asked.searchText;
  if (!text && targetMessageId) {
    const [target] = recent.some((d) => d._id === targetMessageId) ? recent.filter((d) => d._id === targetMessageId) : ((await ctx.runQuery(component.messages.getMessagesByIds as never, defined({ messageIds: [targetMessageId], forModel: true, threadId, userId: threadId ? undefined : userId }))) as Array<MessageDoc | null>);
    text = target?.text || recent.find((d) => d.order === target?.order && d.message?.role === "user")?.text;
  }
  // Without a thread too, the user's others only when asked: else the search refuses, as in Convex.
  const user = o.searchOtherThreads ? (userId ?? ((await ctx.runQuery(component.threads.getThread as never, { threadId } as never)) as { userId?: string } | null)?.userId) : undefined;
  if (!text?.trim()) return { recent, search: [] };
  const found = (await ctx.runQuery(component.messages.searchMessages as never, defined({ text, threadId, searchAllMessagesForUserId: user, targetMessageId, limit: o.searchOptions.limit }))) as MessageDoc[];
  const known = new Set(kept.map((d) => d._id));
  return { recent, search: filterOutOrphanedToolMessages(found.filter((d) => !known.has(d._id))) };
}

/** The docs of a thread that a model would be given, before any prompt. */
export async function fetchContextMessages(
  ctx: ReadsCtx,
  component: AgentComponent,
  args: Omit<Asked, "contextOptions"> & { contextOptions?: ContextOptions | undefined; messages?: AnyMessage[] | undefined; /** The name of `targetMessageId` before. */ upToAndIncludingMessageId?: string | undefined },
): Promise<MessageDoc[]> {
  const targetMessageId = args.targetMessageId ?? args.upToAndIncludingMessageId;
  const last = args.messages?.at(-1);
  const { recent, search } = await contextDocs(ctx, component, { ...args, targetMessageId, searchText: args.searchText ?? (targetMessageId || !last ? undefined : extractText(last as never)), contextOptions: args.contextOptions ?? {} });
  return [...search, ...recent];
}

export const promptArray = (prompt: string | AnyMessage[] | undefined): AnyMessage[] => (!prompt ? [] : typeof prompt === "string" ? [{ role: "user", content: prompt }] : prompt);

type PromptArgs<Ctx> = {
  userId: string | undefined;
  threadId: string | undefined;
  prompt?: string | AnyMessage[] | undefined;
  messages?: AnyMessage[] | undefined;
  promptMessageId?: string | undefined;
  contextOptions?: ContextOptions | undefined;
  contextHandler?: ((ctx: Ctx, args: ContextHandlerArgs) => ModelMessage[] | Promise<ModelMessage[]>) | undefined;
};
/**
 * The messages for the model: what a search finds, the last ones, `messages`, the prompt (`prompt`, or the message
 * `promptMessageId`) and what already answers it.
 */
export async function fetchContextWithPrompt<Ctx extends ReadsCtx>(ctx: Ctx, component: AgentComponent, args: PromptArgs<Ctx>): Promise<{ messages: ModelMessage[]; order: number | undefined; stepOrder: number | undefined }> {
  const { userId, threadId, promptMessageId } = args;
  let prompt = promptArray(args.prompt);
  const last = prompt.at(-1) ?? (promptMessageId ? undefined : args.messages?.at(-1));
  const docs = await contextDocs(ctx, component, { userId, threadId, targetMessageId: promptMessageId, searchText: last && extractText(last as never), contextOptions: args.contextOptions ?? {} });
  const at = promptMessageId ? docs.recent.findIndex((d) => d._id === promptMessageId) : -1;
  const target = docs.recent[at];
  if (!prompt.length && target?.message) prompt = [target.message];
  const search = docsToModelMessages(docs.search);
  const recent = docsToModelMessages(target ? docs.recent.slice(0, at) : docs.recent);
  const inputMessages = (args.messages ?? []).map(toModelMessage);
  const inputPrompt = prompt.map(toModelMessage);
  const existingResponses = docsToModelMessages(target ? docs.recent.slice(at + 1) : []);
  const allMessages = [...search, ...recent, ...inputMessages, ...inputPrompt, ...existingResponses];
  const messages = args.contextHandler ? await args.contextHandler(ctx, { allMessages, search, recent, inputMessages, inputPrompt, existingResponses, userId, threadId }) : allMessages;
  return { messages, order: target?.order, stepOrder: target?.stepOrder };
}
