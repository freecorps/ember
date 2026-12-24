// @vitest-environment happy-dom
// `@freecorps/ember-agent/convex/react` against the client's FakeEmberServer, whose queries give what the real engine gave
// after each commit of a reply: every render is looked at, in StrictMode, also while the socket drops.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { anyApi, EmberClient, unsafeRef } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { EmberProvider, useMutation } from "@freecorps/ember-react";
import { StrictMode, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { optimisticallySendMessage, SmoothText, useSmoothText, useStreamingThreadMessages, useStreamingUIMessages, useThreadMessages, useUIMessages, type ThreadMessagesQuery, type UIMessage, type UIMessagesQuery } from "../src/convex/react.ts";
import { toUIMessages, type MessageDoc, type StreamArgs } from "../src/convex.ts";
import { answerOf, botOf, call, fresh, record, replies, said, thread, type Version } from "./convex-versions.ts";

const api = anyApi as unknown as { chat: { ui: UIMessagesQuery<unknown, UIMessage>; docs: ThreadMessagesQuery<unknown, MessageDoc> } };
const threadId = "t1";
let versions: Version[];
let client: EmberClient;
let server: FakeEmberServer;

beforeEach(async () => {
  fresh();
  const id = thread();
  const bot = botOf([[said("Let me look, now."), call("a")], [said("Once more, then."), call("b")], [said("It is here, and there. Done.")]]);
  versions = await record(id, (ctx) => bot.streamText(ctx, { threadId: id }, { prompt: "go" }, { saveStreamDeltas: { throttleMs: 0 } }));
});
afterEach(() => {
  cleanup();
  client.close();
});

type Args = { paginationOpts: { numItems: number; cursor: string | null; endCursor?: string | null }; streamArgs?: StreamArgs };
/** A client of a server whose thread is at `versions[n]` once `t:at` said so. */
function open(at: number) {
  const list = (map: (docs: MessageDoc[]) => unknown[]) => (db: { all(table: string): any[] }, { paginationOpts: o, streamArgs }: Args) => {
    const v = versions[db.all("at")[0]?.n ?? at]!;
    if (streamArgs?.kind === "list") return { page: [], isDone: true, continueCursor: "", streams: { kind: "list", messages: v.list } };
    if (streamArgs) return { page: [], isDone: true, continueCursor: "", streams: { kind: "deltas", ...answerOf(v, streamArgs.cursors) } };
    const ends = v.docs.map((d) => d._id);
    const from = o.cursor === null ? 0 : ends.indexOf(o.cursor) + 1;
    const to = o.endCursor ? ends.indexOf(o.endCursor) + 1 : Math.min(ends.length, from + o.numItems);
    return { page: map(v.docs.slice(from, to)), isDone: to === ends.length, continueCursor: ends[to - 1] ?? "" };
  };
  server = new FakeEmberServer({
    queries: { "chat:ui": list(toUIMessages) as never, "chat:docs": list((docs) => docs) as never },
    mutations: {
      "t:at": (db, { n }: any) => {
        const row = (db as unknown as { all(t: string): any[] }).all("at")[0];
        return row ? db.patch("at", row._id, { n }) : db.insert("at", { n });
      },
      "t:send": () => null,
    },
  });
  client = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "global:main", backoff: { initialMs: 1, maxMs: 2 } });
}
const show = (children: ReactNode) =>
  render(
    <StrictMode>
      <EmberProvider client={client}>{children}</EmberProvider>
    </StrictMode>,
  );
const go = (n: number) => act(async () => void server.mutateDirect("global:main", "t:at", { n }));

/** Whether each render shows the reply once, and all that the one before did. */
function check(renders: UIMessage[][]) {
  let was = { text: "", results: 0 };
  for (const ui of renders) {
    const r = replies(ui)[0];
    if (!r && !was.text) continue;
    expect(r).toBeDefined();
    expect(r!.messages).toBe(1);
    expect(r!.text.startsWith(was.text), JSON.stringify([was.text, r!.text])).toBe(true);
    expect(r!.results).toBeGreaterThanOrEqual(was.results);
    was = r!;
  }
  return was;
}
const WHOLE = "Let me look, now.Once more, then.It is here, and there. Done.";

describe("useUIMessages", () => {
  it.each([
    ["with a socket that stays", 0, 50],
    ["with one that drops now and then", 4, 50],
    ["over small pages, with one that drops", 5, 2],
  ])("shows a reply grow into its messages, %s", async (_, drops, initialNumItems) => {
    open(1);
    const renders: UIMessage[][] = [];
    let status = "";
    function Thread() {
      const r = useUIMessages(api.chat.ui, { threadId }, { initialNumItems, stream: true });
      renders.push(r.results as UIMessage[]);
      status = r.status;
      return null;
    }
    show(<Thread />);
    await waitFor(() => expect(status).toBe("Exhausted"));
    let streaming = 0;
    for (let n = 2; n < versions.length; n++) {
      if (drops && n % drops === 0) await act(async () => server.dropAll());
      await go(n);
      if (drops) await waitFor(() => expect(server.open()).toHaveLength(1));
      if (renders.at(-1)!.at(-1)!.status === "streaming") streaming++;
    }
    await waitFor(() => expect(renders.at(-1)!.at(-1)).toMatchObject({ role: "assistant", status: "success" }));
    expect(check(renders).text).toBe(WHOLE);
    expect(streaming).toBeGreaterThan(10);
    expect(renders.at(-1)!.map((m) => [m.role, m.key.split("-").slice(-2).join()])).toEqual([["user", "0,0"], ["assistant", "0,1"]]);
    // The key of the reply never changed, for React to keep its bubble.
    expect(new Set(renders.flatMap((ui) => ui.filter((m) => m.role === "assistant").map((m) => m.key.split("-").slice(-2).join())))).toEqual(new Set(["0,1"]));
  });

  it("without stream: pages only, and nothing is asked with streamArgs", async () => {
    open(8);
    let ui: UIMessage[] = [];
    function Thread() {
      ui = useUIMessages(api.chat.ui, { threadId }, { initialNumItems: 50 }).results as UIMessage[];
      return null;
    }
    show(<Thread />);
    await waitFor(() => expect(ui.map((m) => m.status)).toEqual(["success", "pending"]));
    expect(server.subscriptionCount()).toBe(1);
  });

  it("loads the reply it starts in to its beginning, and shows no part of an older one", async () => {
    // Three turns of a user's message and a reply of three steps. Half of the places of an order are empty, so that what
    // is asked to complete one brings a part of the one before it too.
    const docs = versions.at(-1)!.docs;
    const turns = [2, 1, 0].flatMap((order) => docs.map((d) => ({ ...d, _id: `${d._id}-${order}`, order, stepOrder: d.stepOrder * 2, stream: undefined }) as unknown as MessageDoc));
    versions = [{ docs: turns, list: [], deltas: new Map() }];
    open(0);
    let r!: ReturnType<typeof useUIMessages<typeof api.chat.ui>>;
    const starts: number[] = [];
    function Thread() {
      r = useUIMessages(api.chat.ui, { threadId }, { initialNumItems: 2, stream: true });
      if (r.results.length && r.status === "CanLoadMore") starts.push(r.results[0]!.stepOrder);
      return null;
    }
    show(<Thread />);
    await waitFor(() => expect(r.status).toBe("CanLoadMore"));
    expect(r.results.map((m) => [m.order, m.role])).toEqual([[2, "user"], [2, "assistant"]]);
    for (const n of [4, 6]) {
      await act(async () => r.loadMore(3));
      await waitFor(() => expect([r.results.length, r.isLoading]).toEqual([n, false]));
    }
    expect(r.status).toBe("Exhausted");
    expect(new Set(starts)).toEqual(new Set([0]));
  });

  it("another thread, or skip, starts from nothing", async () => {
    open(10);
    const seen: Array<[string, number]> = [];
    function Thread({ id }: { id: string }) {
      const { results } = useUIMessages(api.chat.ui, id === "skip" ? "skip" : { threadId: id }, { initialNumItems: 50, stream: true });
      const live = useStreamingUIMessages(api.chat.ui, id === "skip" ? "skip" : { threadId: id, paginationOpts: undefined } as never);
      seen.push([id, results.length + (live?.length ?? 0)]);
      return null;
    }
    const at = (id: string) => (
      <EmberProvider client={client}>
        <Thread id={id} />
      </EmberProvider>
    );
    const view = render(at("a"));
    await waitFor(() => expect(seen.at(-1)).toEqual(["a", 3]));
    view.rerender(at("b"));
    expect(seen.find(([id]) => id === "b")).toEqual(["b", 0]);
    await waitFor(() => expect(seen.at(-1)).toEqual(["b", 3]));
    view.rerender(at("skip"));
    expect(seen.at(-1)).toEqual(["skip", 0]);
  });
});

describe("the others", () => {
  it("useThreadMessages: the same as message docs, streaming until they are saved", async () => {
    open(1);
    const renders: Array<Array<{ role: string; text?: string | undefined; streaming: boolean; key: string }>> = [];
    function Thread() {
      const { results } = useThreadMessages(api.chat.docs, { threadId }, { initialNumItems: 50, stream: true });
      renders.push(results.map((m) => ({ role: m.message!.role, text: m.text, streaming: m.streaming, key: m.key })));
      return null;
    }
    show(<Thread />);
    for (let n = 2; n < versions.length; n++) await go(n);
    await waitFor(() => expect(renders.at(-1)).toHaveLength(6));
    const text = (r: (typeof renders)[number]) => r.filter((m) => m.role === "assistant").map((m) => m.text ?? "").join("");
    for (const [i, r] of renders.entries()) {
      if (i) expect(text(r).startsWith(text(renders[i - 1]!))).toBe(true);
      expect(new Set(r.map((m) => m.key)).size).toBe(r.length);
    }
    expect(renders.some((r) => r.length > 3 && r.slice(1).every((m) => m.streaming))).toBe(true);
    expect(renders.at(-1)!.map((m) => [m.role, m.streaming])).toEqual([["user", false], ["assistant", false], ["tool", false], ["assistant", false], ["tool", false], ["assistant", false]]);
    expect(text(renders.at(-1)!)).toBe(WHOLE);
  });

  it("gives the same results while nothing changed, for a memo of the app", async () => {
    open(12);
    const seen: unknown[][] = [];
    let again!: () => void;
    function Thread() {
      const [, set] = useState(0);
      again = () => set((n) => n + 1);
      seen.push([useUIMessages(api.chat.ui, { threadId }, { initialNumItems: 50, stream: true }).results, useThreadMessages(api.chat.docs, { threadId }, { initialNumItems: 50, stream: true }).results]);
      return null;
    }
    show(<Thread />);
    await waitFor(() => expect(seen.at(-1)!.map((r) => (r as UIMessage[]).length)).toEqual([2, 3]));
    expect((seen.at(-1)![1] as Array<{ streaming: boolean }>).some((m) => m.streaming)).toBe(true);
    const before = seen.at(-1)!;
    act(again);
    expect(seen.at(-1)).not.toBe(before);
    for (const [i, r] of seen.at(-1)!.entries()) expect(r).toBe(before[i]);
  });

  it("useStreamingUIMessages and useStreamingThreadMessages: only what is being written", async () => {
    open(12);
    let ui: UIMessage[] | undefined;
    let docs: MessageDoc[] | undefined;
    function Live() {
      ui = useStreamingUIMessages(api.chat.ui, { threadId, paginationOpts: { numItems: 0, cursor: null } } as never);
      docs = useStreamingThreadMessages(api.chat.docs, { threadId, startOrder: 0, paginationOpts: { numItems: 0, cursor: null } } as never);
      return null;
    }
    show(<Live />);
    expect([ui, docs]).toEqual([undefined, undefined]);
    await waitFor(() => expect(docs?.length).toBeGreaterThan(0));
    expect(ui).toMatchObject([{ status: "streaming", role: "assistant", order: 0, stepOrder: 1 }]);
    expect(docs![0]).toMatchObject({ status: "pending", streaming: true, order: 0, stepOrder: 1, agentName: "bot", threadId });
    // Beside no messages, they cannot tell that these have it until a while later.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await go(versions.length - 1);
    act(() => vi.advanceTimersByTime(4000));
    expect(ui).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1500));
    expect([ui, docs]).toEqual([[], []]);
    vi.useRealTimers();
  });

  it("optimisticallySendMessage: the message is at the end of its thread until the server's comes", async () => {
    open(versions.length - 1);
    let ui: UIMessage[] = [];
    let send!: (args: { threadId: string; prompt: string }) => Promise<unknown>;
    const shown = vi.fn();
    function Thread() {
      ui = useUIMessages(api.chat.ui, { threadId }, { initialNumItems: 50, stream: true }).results as UIMessage[];
      send = useMutation(unsafeRef<"mutation">("t:send"), { optimisticUpdate: optimisticallySendMessage(api.chat.ui) as never }) as never;
      shown(ui.map((m) => [m.order, m.role, m.status, m.text]).at(-1));
      return null;
    }
    show(<Thread />);
    await waitFor(() => expect(ui).toHaveLength(2));
    await act(async () => void (await send({ threadId, prompt: "and now?" })));
    expect(shown).toHaveBeenCalledWith([1, "user", "pending", "and now?"]);
    await waitFor(() => expect(ui).toHaveLength(2));
  });

  it("useSmoothText and SmoothText: with the cursor", () => {
    open(0);
    let state: unknown;
    function Text() {
      state = useSmoothText("all of it")[1];
      return <SmoothText text="all of it" />;
    }
    expect(render(<Text />).container.textContent).toBe("all of it");
    expect(state).toEqual({ cursor: 9, isStreaming: false });
  });
});
