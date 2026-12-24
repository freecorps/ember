/**
 * `@freecorps/ember-agent/convex/react`: the hooks of `@convex-dev/agent/react` 0.7.14 over a query that returns
 * `listUIMessages` (or `listMessages`) with `streams` from `syncStreams`:
 *
 *   const { results, status, loadMore } = useUIMessages(api.chat.listThreadMessages, { threadId }, { initialNumItems: 10, stream: true });
 *
 * What is not as in Convex: README.md, "Coming from Convex".
 */
import { usePaginatedQuery, useQuery, type UsePaginatedQueryResult } from "@freecorps/ember-react";
import { encodeJsonStable, getFunctionName, type FunctionReference, type PaginationOptions, type PaginationResult, type Visibility } from "@freecorps/ember-values";
import { useEffect, useMemo, useState } from "react";
import { useSmoothText as useSmooth } from "../react.ts";
import { advance, cursorsOf, forget, heldOf, HOLD_MS, liveDocs, liveMessage, mergeUIMessages, nothingLive, shownOf, withoutStreamed, type LiveRow, type LiveState, type LiveStream, type StreamedDoc } from "./live.ts";
import { sorted } from "./content.ts";
import type { UIMessage } from "./ui.ts";
import type { MessageDoc, MessageStatus, StreamArgs, SyncStreamsReturnValue } from "./validators.ts";

export { toUIMessages, type UIMessage } from "./ui.ts";

type Fn<Args, Returns> = FunctionReference<"query", Visibility, Args, Returns, never, null>;
type Loose = Record<string, unknown>;
/** The app's query, when it takes `streamArgs: vStreamArgs` and returns `streams` from `syncStreams`. */
export type StreamQuery<Args = Loose> = FunctionReference<"query", Visibility, { threadId: string; streamArgs?: StreamArgs | undefined } & Args, { streams?: SyncStreamsReturnValue | undefined }>;
type Paged<Args, M> = { threadId: string; paginationOpts: PaginationOptions; streamArgs?: StreamArgs | undefined } & Args extends infer A ? Fn<A, PaginationResult<M> & { streams?: SyncStreamsReturnValue | undefined }> : never;
type UIMessageLike = Pick<UIMessage, "order" | "stepOrder" | "status" | "parts" | "role">;
type MessageDocLike = { order: number; stepOrder: number; status: MessageStatus | "streaming"; message?: MessageDoc["message"] };
export type UIMessagesQuery<Args = unknown, M extends UIMessageLike = UIMessageLike> = Paged<Args, M>;
export type ThreadMessagesQuery<Args = unknown, M extends MessageDocLike = MessageDocLike> = Paged<Args, M>;

/** A query of a thread, by what the hooks need of it: the rest of its types is the app's. */
type PagedQuery<M> = { readonly _type: "query"; readonly _visibility: Visibility; readonly _args: { threadId: string; paginationOpts: PaginationOptions }; readonly _returnType: PaginationResult<M> };
type LiveQuery = { readonly _type: "query"; readonly _visibility: Visibility; readonly _args: { threadId: string; streamArgs?: StreamArgs | undefined }; readonly _returnType: { streams?: SyncStreamsReturnValue | undefined } };
type Given<Q extends { _args: object }> = { [K in keyof Q["_args"] as K extends "paginationOpts" | "streamArgs" ? never : K]: Q["_args"][K] };
type RowOf<Q extends { _returnType: { page: unknown[] } }> = Q["_returnType"]["page"][number];
/** `stream: true` is for a query that can stream: `streamArgs` in its args and `streams` in what it returns. */
type CanStream<Q extends { _args: object; _returnType: object }> = "streamArgs" extends keyof Q["_args"] ? ("streams" extends keyof Q["_returnType"] ? boolean : NoStreams) : NoStreams;
type NoStreams = "To stream, the query must take streamArgs: vStreamArgs and return streams from syncStreams";
type StreamFilter = {
  startOrder?: number | undefined;
  skipStreamIds?: string[] | undefined;
  /** As in Convex. It changes nothing here: a stream is deleted by the save that ends it, so none is left beside its reply. */
  statuses?: MessageStatus[] | undefined;
  /** The shard of the query, as in `useQuery`. */
  shard?: string | undefined;
};
type AnyArgs = Loose & { threadId: string };

// -------------------------------------------------------------------------------------------------------- streams

const useLoose = useQuery as unknown as (ref: unknown, args: Loose | "skip", o: Loose) => { streams?: SyncStreamsReturnValue | undefined } | undefined;
const shardOf = (o: { shard?: string | undefined } | undefined) => (o?.shard === undefined ? {} : { shard: o.shard });
const keyOf = (query: unknown, args: Loose | "skip", shard: string | undefined) => (args === "skip" ? undefined : `${getFunctionName(query as never)}:${shard ?? ""}:${encodeJsonStable(args)}`);
const NO_ROWS: LiveRow[] = [];

/** The streams of a thread beside the messages `rows` shows. Undefined before the first listing. */
function useLive(query: unknown, args: AnyArgs | "skip", o: StreamFilter, rows: readonly LiveRow[] = NO_ROWS): LiveStream[] | undefined {
  const key = keyOf(query, args, o.shard);
  const [stored, setState] = useState<LiveState>(() => nothingLive(key));
  const state = stored.key === key ? stored : nothingLive(key);
  // Rounded, so that a page more does not make another subscription each time.
  const startOrder = Math.floor((o.startOrder ?? 0) / 10) * 10;
  const on = (streamArgs: StreamArgs) => (args === "skip" ? args : { ...args, streamArgs });
  const list = useLoose(query, on({ kind: "list", startOrder }), shardOf(o))?.streams;
  const cursors = cursorsOf(state);
  const answer = useLoose(query, cursors.length ? on({ kind: "deltas", cursors }) : "skip", shardOf(o))?.streams;
  const next = advance(state, { listed: list?.kind === "list" ? list.messages : undefined, answer: answer?.kind === "deltas" ? answer : undefined, rows, at: Date.now() });
  // While it renders, so that nothing is shown between what a query says and what comes of it.
  if (next !== stored) setState(next);
  const held = heldOf(next).join();
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => setState((s) => (s.key === key ? forget(s, held.split(",")) : s)), HOLD_MS);
    return () => clearTimeout(timer);
  }, [held, key]);
  const skip = o.skipStreamIds?.join();
  return useMemo(() => (next.listed && key !== undefined ? shownOf(next, { startOrder: o.startOrder, skipStreamIds: skip?.split(",") }) : undefined), [next, key, o.startOrder, skip]);
}

/** Only the replies being written, as UI messages; `useUIMessages` has them in their places. */
export function useStreamingUIMessages<Query extends LiveQuery>(query: Query, args: Given<Query> | "skip", options: StreamFilter = {}): UIMessage[] | undefined {
  const live = useLive(query, args as AnyArgs | "skip", options);
  const threadId = args === "skip" ? "" : (args as unknown as AnyArgs).threadId;
  return useMemo(() => live?.map((s) => liveMessage(threadId, s)), [live, threadId]);
}
const docsOf = (threadId: string, live: LiveStream[]) => live.flatMap((s) => liveDocs(threadId, liveMessage(threadId, s), s.info));
/** Only the replies being written, as message docs. */
export function useStreamingThreadMessages<Query extends LiveQuery>(query: Query, args: (Given<Query> & { startOrder?: number }) | "skip", options: StreamFilter = {}): StreamedDoc[] | undefined {
  const { startOrder, ...given } = (args === "skip" ? {} : args) as AnyArgs & { startOrder?: number };
  const live = useLive(query, args === "skip" ? args : (given as AnyArgs), { startOrder, ...options });
  return useMemo(() => live && docsOf(given.threadId, live), [live, given.threadId]);
}

// ------------------------------------------------------------------------------------------------------- messages

type Placed = { order: number; stepOrder: number };
const PAGE = 100;
/**
 * `usePaginatedQuery` over a thread, where a page may end inside an order: the oldest one asked for is loaded to its
 * first message, and what came of an older one stays hidden until the next `loadMore`. Results start with a whole reply.
 */
function usePaginatedOrders<M extends Placed>(query: unknown, args: AnyArgs | "skip", o: { initialNumItems: number; shard?: string | undefined }): UsePaginatedQueryResult<M> {
  const paged = (usePaginatedQuery as unknown as (ref: unknown, args: unknown, o: Loose) => UsePaginatedQueryResult<M>)(query, args, { initialNumItems: o.initialNumItems, ...shardOf(o) });
  const { results, loadMore } = paged;
  const key = keyOf(query, args, o.shard);
  const [stored, setState] = useState<{ key: string | undefined; target?: number | undefined; from?: string | undefined }>({ key });
  let { target, from } = stored.key === key ? stored : { target: undefined, from: undefined };
  const oldest = useMemo(() => results.reduce<M | undefined>((a, b) => (!a || b.order < a.order || (b.order === a.order && b.stepOrder < a.stepOrder) ? b : a), undefined), [results]);
  const at = oldest && `${oldest.order}/${oldest.stepOrder}`;
  if (!oldest) target = undefined;
  else {
    if (from !== undefined && (from !== at || paged.status === "Exhausted")) [target, from] = [oldest.order, undefined];
    if (target === undefined || oldest.order > target) target = oldest.order;
  }
  if (stored.key !== key || stored.target !== target || stored.from !== from) setState({ key, target, from });
  const rest = oldest && paged.status === "CanLoadMore" && oldest.order === target ? Math.min(oldest.stepOrder, PAGE) : 0;
  useEffect(() => {
    if (rest > 0) loadMore(rest);
  }, [rest, at, loadMore]);
  const visible = useMemo(() => (target === undefined || results.every((m) => m.order >= target) ? results : results.filter((m) => m.order >= target)), [results, target]);
  const hidden = visible.length < results.length;
  const status = rest > 0 ? "LoadingMore" : hidden && paged.status === "Exhausted" ? "CanLoadMore" : paged.status;
  return useMemo(
    () => ({
      results: visible,
      status,
      isLoading: status === "LoadingFirstPage" || status === "LoadingMore",
      loadMore(numItems: number) {
        if (status !== "CanLoadMore") return;
        if (hidden) return setState({ key, target: oldest!.order });
        setState({ key, target, from: at });
        loadMore(numItems);
      },
    }),
    [visible, status, hidden, key, oldest, target, at, loadMore],
  );
}

type PagedOptions = Omit<StreamFilter, "startOrder"> & { initialNumItems: number };
/** A thread's pages, and the streams beside them when asked for. */
function useThread<M extends LiveRow>(query: unknown, args: AnyArgs | "skip", o: PagedOptions & { stream?: unknown }) {
  const paged = usePaginatedOrders<M>(query, args, o);
  const startOrder = paged.results.reduce((n, m) => Math.min(n, m.order), Infinity);
  const live = useLive(query, !o.stream || args === "skip" || paged.status === "LoadingFirstPage" ? "skip" : { ...args, paginationOpts: { numItems: 0, cursor: null } }, { ...o, startOrder: startOrder === Infinity ? 0 : startOrder }, paged.results);
  return { paged, live: live ?? NO_STREAMS, threadId: args === "skip" ? "" : args.threadId };
}
const NO_STREAMS: LiveStream[] = [];

/** A thread's messages, oldest first, for a query over `listUIMessages`; with `stream`, a reply grows while it is written. */
export function useUIMessages<Query extends PagedQuery<UIMessageLike>>(query: Query, args: Given<Query> | "skip", options: PagedOptions & { stream?: CanStream<Query> }): UsePaginatedQueryResult<RowOf<Query>> {
  const { paged, live, threadId } = useThread<UIMessage>(query, args as unknown as AnyArgs | "skip", options);
  const results = useMemo(() => mergeUIMessages(threadId, paged.results, live), [paged.results, live, threadId]);
  return useMemo(() => ({ ...paged, results: results as RowOf<Query>[] }), [paged, results]);
}
/** The same for a query over `listMessages`, as message docs. */
export function useThreadMessages<Query extends PagedQuery<MessageDocLike>>(query: Query, args: Given<Query> | "skip", options: PagedOptions & { stream?: CanStream<Query> }): UsePaginatedQueryResult<RowOf<Query> & { streaming: boolean; key: string }> {
  const { paged, live, threadId } = useThread<MessageDoc>(query, args as unknown as AnyArgs | "skip", options);
  const results = useMemo(() => {
    const docs = docsOf(threadId, live);
    const starts = live.map(({ info }) => info);
    return sorted([...withoutStreamed(paged.results, starts).map((m) => ({ ...m, streaming: false })), ...docs]).map((m) => ({ ...m, key: `${threadId}-${m.order}-${m.stepOrder}` }));
  }, [paged.results, live, threadId]);
  return useMemo(() => ({ ...paged, results: results as unknown as Array<RowOf<Query> & { streaming: boolean; key: string }> }), [paged, results]);
}

// ------------------------------------------------------------------------------------------------------- sending

type Store = { getAllQueries(ref: never): Array<{ args: Loose; value: unknown }>; setQuery(ref: never, args: never, value: never): void };
/**
 * An optimistic update that shows a sent message at the end of its thread until the server's comes:
 *
 *   useMutation(api.chat.send, { optimisticUpdate: optimisticallySendMessage(api.chat.listThreadMessages) })
 *
 * for a mutation that takes `{ threadId, prompt }`; one with other args calls it with these.
 */
export function optimisticallySendMessage(query: PagedQuery<MessageDocLike> | PagedQuery<UIMessageLike>): (store: object, args: { threadId: string; prompt: string }, mutation?: { mid: string; createdAt: number }) => void {
  return (store, { prompt, ...rest }, mutation) => {
    const s = store as Store;
    type Page = { page: Array<Placed & Loose> };
    const pages = s.getAllQueries(query as never).filter((q) => q.args.threadId === rest.threadId && !q.args.streamArgs) as Array<{ args: Loose & { paginationOpts?: { cursor: string | null } }; value: Page | undefined }>;
    const order = Math.max(-1, ...pages.flatMap((q) => q.value?.page.map((m) => m.order) ?? [])) + 1;
    const id = mutation?.mid ?? globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
    const sent = { ...rest, _creationTime: mutation?.createdAt ?? Date.now(), _id: id, id, key: `${rest.threadId}-${order}-0`, order, stepOrder: 0, status: "pending", tool: false, message: { role: "user", content: prompt }, parts: [{ type: "text", text: prompt }], role: "user", text: prompt };
    for (const { args, value } of pages) if (value && args.paginationOpts?.cursor === null) s.setQuery(query as never, args as never, { ...value, page: [sent, ...value.page] } as never);
  };
}

export type SmoothTextOptions = { charsPerSec?: number; startStreaming?: boolean };
/** Shows `text` at a steady rate while it grows: `useSmoothText` of `@freecorps/ember-agent/react`, with the cursor. */
export function useSmoothText(text: string, options: SmoothTextOptions = {}): [string, { cursor: number; isStreaming: boolean }] {
  const [shown, { isStreaming }] = useSmooth(text, options);
  return [shown, { cursor: shown.length, isStreaming }];
}
export function SmoothText({ text, ...options }: { text: string } & SmoothTextOptions): string {
  return useSmoothText(text, options)[0];
}
