// What a client shows of a reply of `/convex` while it is written, when its queries are not at the same version.
import { jsonSchema } from "ai";
import { beforeEach, describe, expect, it } from "vitest";
import { createTool, sorted, toUIMessages, type MessageDoc, type StreamMessage, type UIMessage } from "../src/convex.ts";
import { advance, combineUIMessages, cursorsOf, forget, heldOf, liveDocs, liveMessage, mergeUIMessages, nothingLive, shownOf, withoutStreamed, type LiveRow, type LiveState } from "../src/convex/live.ts";
import { answerOf, botOf, call, fresh, left, on, prompt, record, replies, said, thread, TWO_STEPS, type Version } from "./convex-versions.ts";

beforeEach(fresh);
const NOW = { saveStreamDeltas: { throttleMs: 0 } };

type Which = { page: boolean; older: boolean; list: boolean; deltas: boolean };
const ALL: Which = { page: true, older: true, list: true, deltas: true };
/** The app's query: `listUIMessages` or `listMessages`, as they are or with fields of its own, without `stream`. */
type Query = { docs: boolean; mapped: boolean };
const withoutStream = <T extends { stream?: unknown }>({ stream: _, ...rest }: T) => rest as T;
/**
 * A client of its subscriptions, each at a version of its own, as after a reconnect. The messages are in two pages: the
 * ones before `[order, stepOrder]`, and the ones from there on.
 */
function reader(threadId: string, versions: Version[], cut: [number, number], { docs, mapped }: Query) {
  let state: LiveState = nothingLive(threadId);
  let page = -1;
  let older = -1;
  let list = -1;
  let answer: { asked: string; v: number } | undefined;
  return {
    /** The server answers these at version `v`. */
    see(v: number, which: Which) {
      if (which.page) page = v;
      if (which.older) older = v;
      if (which.list) list = v;
      if (which.deltas) answer = { asked: JSON.stringify(cursorsOf(state)), v };
    },
    render(): UIMessage[] {
      if (page < 0 || older < 0) return [];
      const isOlder = (m: MessageDoc) => m.order < cut[0] || (m.order === cut[0] && m.stepOrder < cut[1]);
      const pages = [versions[page]!.docs.filter((m) => !isOlder(m)), versions[older]!.docs.filter(isOlder)];
      const all = docs ? (pages.flat() as unknown as UIMessage[]) : pages.flatMap((p) => toUIMessages(p));
      const rows = mapped ? all.map(withoutStream) : all;
      for (;;) {
        const cursors = cursorsOf(state);
        const current = answer?.asked === JSON.stringify(cursors) ? answer : undefined;
        const next = advance(state, { listed: list < 0 ? undefined : versions[list]!.list, answer: current && answerOf(versions[current.v]!, cursors), rows, at: 0 });
        if (next === state) break;
        state = next;
      }
      const live = shownOf(state);
      if (!docs) return mergeUIMessages(threadId, rows, live);
      // As `useThreadMessages` does.
      const shown = [...withoutStreamed(rows, live.map((s) => s.info)), ...live.flatMap((s) => liveDocs(threadId, liveMessage(threadId, s), s.info))];
      return combineUIMessages(toUIMessages(sorted(shown as unknown as MessageDoc[])));
    },
  };
}
function random(seed: number) {
  let x = seed + 1;
  return () => ((x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9), ((x ^= x >>> 13) >>> 0) / 2 ** 32);
}
/** Whether `all` has the characters of `part`, in order. */
function inOrder(all: string, part: string) {
  let i = 0;
  for (const x of all) if (x === part[i]) i++;
  return i === part.length;
}

/**
 * Two replies to one prompt: the second is asked for while the first is written, and begins before the first writes
 * more. (Without that wait a slow computer may finish the first one before, and the prompt has its answer.)
 */
const askedAgain = (threadId: string, text: string) =>
  record(threadId, async (ctx) => {
    const ask = (said: any, args: object) => botOf([[said]]).streamText(ctx, { threadId }, args as never, NOW).catch(() => undefined);
    const promptMessageId = prompt(threadId, "go");
    let n = 0;
    let second: Promise<unknown> | undefined;
    let begins = () => {};
    const begun = new Promise<void>((done) => (begins = done));
    const { write } = on;
    on.write = (name) => {
      write(name);
      if (second && name.endsWith("generations:begin")) begins();
      if (!name.endsWith("streams:append")) return;
      if (second) return begun;
      if (++n === 6) second = ask(said("Another answer, here."), { promptMessageId });
    };
    await ask(said(`${text}Done and done.`), { promptMessageId });
    await second;
  });

describe.each<[string, Query]>([
  ["UI messages", { docs: false, mapped: false }],
  ["message docs", { docs: true, mapped: false }],
  ["UI messages without `stream`", { docs: false, mapped: true }],
  ["message docs without `stream`", { docs: true, mapped: true }],
])("a reader whose queries are not at the same version, over %s", (_, query) => {
  /**
   * Walks through `versions` with a random subset of the subscriptions answered each time: nothing shown is ever less.
   * From nothing, or from `all` at one version. `apart`: each of the two pages of messages too, from when the older one
   * ended where it does. (Not where a stream goes on after another reply of its order: a page that is behind the other
   * can then show its first step beside it, until it is not.) `steady`: from nothing, and each version answered to all.
   * `most`: the replies of an order.
   */
  function walk(threadId: string, versions: Version[], seed: number, from: "nothing" | "all" | "apart" | "steady" = "nothing", most = 1) {
    const steady = from === "steady";
    const apart = from === "apart";
    // Of a stream before the one that goes on, what is missing comes with its messages: between what is shown.
    const starts = (all: string, part: string) => (from === "all" ? inOrder(all, part) : all.startsWith(part));
    const rnd = random(seed);
    const last = versions.at(-1)!.docs;
    const at = last[Math.floor(rnd() * last.length)]!;
    const client = reader(threadId, versions, [at.order, at.stepOrder], query);
    const end = replies(toUIMessages(last));
    let shown: ReturnType<typeof replies> = {};
    let v = Math.floor(rnd() * versions.length * 0.7);
    if (steady) v = 0;
    else if (from !== "nothing") {
      if (apart) v = Math.max(v, versions.findIndex((x) => x.docs.some((m) => m._id === at._id)));
      client.see(v, ALL);
      client.render();
      client.see(v, ALL);
      shown = replies(client.render());
    }
    const together = steady || seed % 5 === 0;
    for (;;) {
      const which = { page: together || rnd() < 0.4, older: rnd() < 0.4, list: together || rnd() < 0.4, deltas: together || rnd() < 0.4 };
      const over = v === versions.length - 1;
      // At the end each is answered, one at a time, in any order.
      const order = (["page", "older", "list", "deltas"] as const).map((k) => ({ k, at: rnd() })).sort((a, b) => a.at - b.at);
      const steps = over ? order.map(({ k }) => ({ page: false, older: false, list: false, deltas: false, [k]: true })) : [which];
      for (const s of steps) {
        if (!apart) s.older = s.page;
        client.see(v, s);
        const now = replies(client.render());
        const where = `seed ${seed}, version ${v} of ${versions.length}`;
        for (const [o, was] of Object.entries(shown)) {
          const r = now[Number(o)]!;
          expect(r, where).toBeDefined();
          expect(starts(r.text, was.text), `${where}: ${JSON.stringify([was.text, r.text])}`).toBe(true);
          expect(was.calls.every((id) => r.calls.includes(id)) && new Set(r.calls).size === r.calls.length, where).toBe(true);
          expect(r.results, where).toBeGreaterThanOrEqual(was.results);
        }
        for (const [o, r] of Object.entries(now)) {
          expect(starts(end[Number(o)]!.text, r.text), `${where}: ${JSON.stringify(r.text)}`).toBe(true);
          expect(r.messages, where).toBeGreaterThan(0);
          expect(r.messages, where).toBeLessThanOrEqual(most);
        }
        shown = now;
      }
      if (over) break;
      v = Math.min(versions.length - 1, v + 1 + (steady ? 0 : Math.floor(rnd() * (seed % 3 === 0 ? 8 : 2))));
    }
    client.see(versions.length - 1, ALL);
    expect(replies(client.render())).toEqual(end);
  }

  it("never shows a reply gone, twice or shorter than it was", async () => {
    const threadId = thread();
    const bot = botOf([[said("Let me look, now."), call("a")], [said("Once more, then."), call("b")], [said("It is here, and there. Done.")]]);
    const versions = await record(threadId, (ctx) => bot.streamText(ctx, { threadId }, { prompt: "go" }, NOW));
    expect(versions.length).toBeGreaterThan(20);
    expect(toUIMessages(versions.at(-1)!.docs).map((m) => [m.role, m.status, m.text])).toEqual([
      ["user", "success", "go"],
      ["assistant", "success", "Let me look, now. Once more, then. It is here, and there. Done."],
    ]);
    for (let seed = 0; seed < 600; seed++) walk(threadId, versions, seed, seed % 2 ? "apart" : "nothing");
  });

  it("nor of two that are written at once in a thread", async () => {
    const threadId = thread();
    const one = botOf(TWO_STEPS);
    const two = botOf([[said("Another one, meanwhile."), call("c")], [said("That is all, now, of it, in short.")]]);
    const versions = await record(threadId, (ctx) => Promise.all([one.streamText(ctx, { threadId }, { prompt: "go" }, NOW), two.streamText(ctx, { threadId }, { prompt: "and you" }, NOW)]));
    expect(Math.max(...versions.map((v) => v.list.length))).toBe(2);
    expect(replies(toUIMessages(versions.at(-1)!.docs))).toMatchObject({ 0: { text: "Let me look, now.It is here, and there. Done." }, 1: { text: "Another one, meanwhile.That is all, now, of it, in short." } });
    for (let seed = 0; seed < 300; seed++) walk(threadId, versions, seed);
    expect(left()).toEqual([0, 0]);
  });

  it("nor of one beside a reply without deltas", async () => {
    const threadId = thread();
    const versions = await record(threadId, (ctx) => Promise.all([botOf(TWO_STEPS).streamText(ctx, { threadId }, { prompt: "go" }, NOW), botOf(TWO_STEPS).generateText(ctx, { threadId }, { prompt: "and you" })]));
    expect(Math.max(...versions.map((v) => v.list.length))).toBe(1);
    for (let seed = 0; seed < 300; seed++) walk(threadId, versions, seed);
  });

  it("nor of one that goes on after another in its order", async () => {
    const threadId = thread();
    const one = botOf(TWO_STEPS, { maxSteps: 1 });
    const two = botOf([[said("Once more, then."), call("b")], [said("It is here.")]]);
    const versions = await record(threadId, async (ctx) => {
      const r = await one.streamText(ctx, { threadId }, { prompt: "go" }, NOW);
      await two.streamText(ctx, { threadId }, { promptMessageId: r.savedMessages!.at(-1)!._id }, NOW);
    });
    expect(toUIMessages(versions.at(-1)!.docs).map((m) => [m.role, m.order, m.text])).toEqual([
      ["user", 0, "go"],
      ["assistant", 0, "Let me look, now. Once more, then. It is here."],
    ]);
    walk(threadId, versions, 0, "steady");
    // A UI message of both does not say where the second one begins without `stream`: a client that has to have seen it, README.
    if (query.mapped && !query.docs) return;
    for (let seed = 0; seed < 300; seed++) walk(threadId, versions, seed, "all");
  });

  it("nor of one that waits for an approval, and goes on from it", async () => {
    const threadId = thread();
    const find = createTool({ inputSchema: jsonSchema<object>({ type: "object" }), needsApproval: true, execute: async () => "found" });
    const versions = await record(threadId, async (ctx) => {
      const r = await botOf([[said("Let me look, if I may."), call("a")]], { tools: { find } }).streamText(ctx, { threadId }, { prompt: "go" }, NOW);
      const parts = r.savedMessages!.flatMap((m) => m.message!.content as Array<{ type: string; approvalId?: string }>);
      const bot = botOf([[said("It is here, and there. Done.")]], { tools: { find } });
      const { messageId } = await bot.approveToolCall(ctx, { threadId, approvalId: parts.find((p) => p.type === "tool-approval-request")!.approvalId! });
      await bot.streamText(ctx, { threadId }, { promptMessageId: messageId }, NOW);
    });
    const [, reply] = toUIMessages(versions.at(-1)!.docs);
    expect([reply!.status, reply!.text]).toEqual(["success", "Let me look, if I may. It is here, and there. Done."]);
    expect(reply!.parts.find((p) => p.type === "tool-find")).toMatchObject({ state: "output-available", output: "found", approval: { approved: true } });
    for (let seed = 0; seed < 40; seed++) walk(threadId, versions, seed, "steady");
    if (query.mapped && !query.docs) return;
    for (let seed = 0; seed < 300; seed++) walk(threadId, versions, seed, "all");
  });

  it("nor of one whose approved calls each have a message for their result, which puts the stream further on", async () => {
    const threadId = thread();
    const find = createTool({ inputSchema: jsonSchema<object>({ type: "object" }), needsApproval: true, execute: async () => "x".repeat(1_200_000) });
    const versions = await record(threadId, async (ctx) => {
      const r = await botOf([[said("Let me look, if I may."), call("a"), call("b")]], { tools: { find } }).streamText(ctx, { threadId }, { prompt: "go" }, NOW);
      const parts = r.savedMessages!.flatMap((m) => m.message!.content as Array<{ type: string; approvalId?: string }>);
      const bot = botOf([[said("It is here, and there. Done.")]], { tools: { find } });
      const { messageId } = await bot.respondToToolCallApprovals(ctx, { threadId, decisions: parts.filter((p) => p.type === "tool-approval-request").map((p) => ({ approvalId: p.approvalId!, approved: true })) });
      await bot.streamText(ctx, { threadId }, { promptMessageId: messageId }, NOW);
    });
    // The first stream's place, and the two of the second one.
    expect([...new Set(versions.flatMap((v) => v.list.map((s) => s.stepOrder)))]).toEqual([1, 3, 4]);
    expect(replies(toUIMessages(versions.at(-1)!.docs))).toMatchObject({ 0: { calls: ["a", "b"], results: 2, text: "Let me look, if I may.It is here, and there. Done." } });
    for (let seed = 0; seed < 40; seed++) walk(threadId, versions, seed, "steady");
    if (query.mapped && !query.docs) return;
    for (let seed = 0; seed < 100; seed++) walk(threadId, versions, seed, "all");
  });

  it("nor of one that is asked again while it is written", async () => {
    const threadId = thread();
    const versions = await askedAgain(threadId, "It is here, and there. ");
    expect(toUIMessages(versions.at(-1)!.docs).map((m) => [m.status, m.text])).toEqual([["success", "go"], ["failed", expect.stringMatching(/^It is here/)], ["success", "Another answer, here."]]);
    walk(threadId, versions, 0, "steady", 2);
    for (let seed = 0; seed < 300; seed++) walk(threadId, versions, seed, "all", 2);
  });

  it("nor of one that is stopped", async () => {
    const threadId = thread();
    const versions = await record(threadId, async (ctx) => {
      let calls = 0;
      const stop = new AbortController();
      const { write } = on;
      on.write = (name) => {
        if (name === "@agent/streams:append" && ++calls === 9) stop.abort();
        return write(name);
      };
      await botOf(TWO_STEPS).streamText(ctx, { threadId }, { prompt: "go", abortSignal: stop.signal }, NOW);
    });
    expect(versions.at(-1)!.docs[0]!.status).toBe("failed");
    expect(left()).toEqual([0, 0]);
    for (let seed = 0; seed < 300; seed++) walk(threadId, versions, seed);
  });
});

describe("a reader whose app says its messages in its own way", () => {
  const each = (f: (m: UIMessage) => Partial<UIMessage>) => (docs: MessageDoc[]) => toUIMessages(docs).map((m) => withoutStream({ ...m, ...f(m) }));
  const texts = (f: (text: string) => string) => each((m) => ({ text: f(m.text), parts: m.parts.map((p) => (p.type === "text" ? { ...p, text: f(p.text) } : p)) }));
  const success = (docs: MessageDoc[]) => docs.filter((m) => m.status === "success");
  const maps: Array<[string, (docs: MessageDoc[]) => UIMessage[]]> = [
    ["as they are", toUIMessages],
    ["without stream", each(() => ({}))],
    ["trimmed", texts((t) => t.trim())],
    ["redacted", texts((t) => t.replace("there", "[x]"))],
    ["without the parts of tools", each((m) => ({ parts: m.parts.filter((p) => !p.type.startsWith("tool-")) }))],
    ["without reasoning", each((m) => ({ parts: m.parts.filter((p) => p.type !== "reasoning") }))],
    ["only those that ended well", (docs) => toUIMessages(success(docs))],
    ["only those, without stream", (docs) => each(() => ({}))(success(docs))],
  ];
  const DONE = "It is here, and there. ";
  const again: Array<[string, (threadId: string) => Promise<Version[]>, replies?: number]> = [
    ["a reply with a tool", (threadId) => record(threadId, (ctx) => botOf([[{ type: "reasoning", text: "hm. " }, said("Let me look, now. "), call("a")], [said(DONE)]]).streamText(ctx, { threadId }, { prompt: "go" }, NOW))],
    ["one whose start is in its prompt", (threadId) => record(threadId, (ctx) => botOf([[said(`${DONE}Done and done.`)]]).streamText(ctx, { threadId }, { prompt: `say: ${DONE}` }, NOW))],
    [
      "one that is stopped",
      (threadId) =>
        record(threadId, async (ctx) => {
          let n = 0;
          const stop = new AbortController();
          const { write } = on;
          on.write = (name) => {
            if (name.endsWith("streams:append") && ++n === 6) stop.abort();
            return write(name);
          };
          await botOf([[said(`${DONE}Done and done.`)]]).streamText(ctx, { threadId }, { prompt: "go", abortSignal: stop.signal }, NOW);
        }),
    ],
    [
      "one that is made again",
      (threadId) =>
        record(threadId, async (ctx) => {
          const r = await botOf([[said(DONE)]]).streamText(ctx, { threadId }, { prompt: "go" }, NOW);
          await botOf([[said(DONE)]]).streamText(ctx, { threadId }, { promptMessageId: r.promptMessageId, regenerate: true }, NOW);
        }),
    ],
    [
      "one that goes on after another",
      (threadId) =>
        record(threadId, async (ctx) => {
          const r = await botOf([[said("Let me look, now. "), call("a")]], { maxSteps: 1 }).streamText(ctx, { threadId }, { prompt: "go" }, NOW);
          await botOf([[said("Once more, then. ")]]).streamText(ctx, { threadId }, { promptMessageId: r.savedMessages!.at(-1)!._id }, NOW);
        }),
    ],
    ["one that is asked again while it is written", (threadId) => askedAgain(threadId, DONE), 2],
  ];
  describe.each(again)("%s", (what, make, replies = 1) => {
    it.each(maps)("%s: one reply at a time, and at its end the app's version, at once", async (name, map) => {
      const threadId = thread();
      const versions = await make(threadId);
      let s = nothingLive("t");
      let streamed = 0;
      for (const [i, v] of versions.entries()) {
        const rows = map(v.docs);
        for (let j = 0; j < 4; j++) s = advance(s, { listed: v.list, answer: answerOf(v, cursorsOf(s)), rows, at: 0 });
        const shown = mergeUIMessages("t", rows, shownOf(s));
        expect(shown.filter((m) => m.role === "assistant").length, `version ${i}`).toBeLessThanOrEqual(replies);
        if (shownOf(s).length) streamed++;
        // The one before it is what its messages say, as soon as they do.
        const ended = combineUIMessages(sorted(rows)).filter((m) => m.role === "assistant" && m.status === "failed");
        expect(shown.filter((m) => m.status === "failed"), `version ${i}`).toEqual(ended);
        if (v.list.length) continue;
        // One that ended badly is in no list of those that ended well: held, as its messages may only be late.
        if (name.startsWith("only") && !rows.some((m) => m.role === "assistant")) continue;
        // Nor does one say that a reply went on after another, when it names no stream either: README.
        if (name === "only those, without stream" && what === "one that goes on after another") continue;
        expect(shown, `version ${i}`).toEqual(combineUIMessages(sorted(rows)));
      }
      expect(streamed).toBeGreaterThan(3);
    });
  });
});

describe("a stream beside its messages", () => {
  const info = (streamId: string, order: number, stepOrder: number): StreamMessage => ({ streamId, status: "streaming", order, stepOrder });
  const says = (streamId: string, text: string) => ({ deltas: [{ streamId, start: 0, end: 2, parts: [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }] }] });
  /** The state of a client that has seen `listed`, each with what it said. */
  const having = (listed: StreamMessage[], rows: LiveRow[] = []) => {
    const s = advance(nothingLive("k"), { listed, rows, at: 0 });
    return advance(s, { listed, answer: { deltas: listed.flatMap((x) => says(x.streamId, `of ${x.streamId}`).deltas) }, rows, at: 0 });
  };
  const row = (order: number, stepOrder: number, status: string, stream?: LiveRow["stream"]): LiveRow => ({ order, stepOrder, status, ...(stream ? { stream } : {}) });

  it("is gone as soon as it ends, for a reader of the streams alone", () => {
    const s = having([info("s1", 0, 1)]);
    expect(shownOf(advance(s, { listed: [info("s1", 0, 1)], at: 0 }))).toHaveLength(1);
    expect(advance(s, { listed: [], at: 0 }).streams).toEqual({});
  });
  it("that is over, in an app whose query does not say which stream a message is of: a finished one in its place has it", () => {
    const s = having([info("s1", 0, 1)], [row(0, 1, "pending")]);
    expect(shownOf(s)).toHaveLength(1);
    expect(shownOf(advance(s, { listed: [], rows: [row(0, 1, "pending")], at: 0 }))).toHaveLength(1);
    // A step that is saved, and the next one's row: it goes on.
    expect(shownOf(advance(s, { listed: [], rows: [row(0, 1, "success"), row(0, 3, "pending")], at: 0 }))).toHaveLength(1);
    expect(shownOf(advance(s, { listed: [], rows: [row(0, 1, "success")], at: 0 }))).toEqual([]);
  });
  it("that went on after another, in an app whose query does not say so: the row of both has it, once it was seen open", () => {
    const s = having([info("s2", 0, 3)], [row(0, 1, "pending")]);
    expect(shownOf(advance(s, { listed: [], rows: [row(0, 1, "pending")], at: 0 }))).toHaveLength(1);
    expect(shownOf(advance(s, { listed: [], rows: [row(0, 1, "success")], at: 0 }))).toEqual([]);
    // Not seen open while it was listed: the row may be of the first one only.
    const behind = advance(having([info("s2", 0, 3)]), { listed: [], rows: [row(0, 1, "pending")], at: 0 });
    expect(shownOf(advance(behind, { listed: [], rows: [row(0, 1, "success")], at: 0 }))).toHaveLength(1);
    const late = advance(having([info("s2", 0, 3)], [row(0, 1, "success")]), { listed: [], rows: [row(0, 1, "success")], at: 0 });
    expect([shownOf(late).length, heldOf(late)]).toEqual([1, ["s2"]]);
  });
  it("goes where the listing puts it, when a result took its place", () => {
    const s = having([info("s1", 0, 3)]);
    const moved = advance(s, { listed: [info("s1", 0, 4)], at: 0 });
    expect(shownOf(moved).map((x) => [x.info.stepOrder, x.said])).toEqual([[4, shownOf(s)[0]!.said]]);
    // The same object while it says the same: nothing is shown again.
    expect(advance(moved, { listed: moved.listed, at: 0 })).toBe(moved);
    expect(advance(moved, { listed: [info("s1", 0, 4)], at: 0 }).streams).toBe(moved.streams);
  });
  it("is hidden for a finished reply that ends with what it says, and for nothing else with its words", () => {
    const ui = (stepOrder: number, role: string, status: string, text: string): LiveRow => ({ ...row(0, stepOrder, status), role, text });
    const doc = (stepOrder: number, role: string, status: string, text: string): LiveRow => ({ ...row(0, stepOrder, status), message: { role }, text });
    for (const says of [ui, doc]) {
      const s = having([info("s2", 0, 2)], [says(1, "assistant", "pending", "")]);
      const shown = (...rows: LiveRow[]) => shownOf(advance(s, { rows, at: 0 })).length;
      const go = says(0, "user", "success", "go");
      expect(shown(go, says(1, "assistant", "success", "Well. of s2"))).toBe(0);
      expect(shown(go, says(1, "assistant", "success", "of s2, or not"))).toBe(1);
      expect(shown(go, says(1, "assistant", "failed", "of s2"))).toBe(1);
      expect(shown(says(0, "user", "success", "say: of s2"), says(1, "assistant", "failed", ""))).toBe(1);
    }
  });
  it("whose messages the app's query leaves out is held, then forgotten", () => {
    const s = advance(having([info("s1", 0, 1)]), { listed: [], rows: [], at: 0 });
    expect([shownOf(s).length, heldOf(s)]).toEqual([1, ["s1"]]);
    expect(shownOf(forget(s, heldOf(s)))).toEqual([]);
  });
  it("that was deleted with its messages is gone with them", () => {
    const rows = [row(0, 1, "pending", { streamId: "s1", live: true })];
    const s = having([info("s1", 0, 1)], rows);
    expect(shownOf(advance(s, { listed: [], rows, at: 0 }))).toHaveLength(1);
    expect(shownOf(advance(s, { listed: [], rows: [], at: 0 }))).toEqual([]);
  });
  it("of two in one order, what the one that ended first said stays", () => {
    const rows = [
      { ...row(0, 1, "pending", { streamId: "s1", live: true }), id: "a" },
      { ...row(0, 3, "success", { streamId: "s2", live: false }), id: "b" },
    ].map((r) => ({ ...r, role: "assistant", parts: [{ type: "text", text: r.id }], text: r.id }) as unknown as UIMessage);
    const s = having([info("s1", 0, 1)], rows);
    expect(mergeUIMessages("t", rows, shownOf(s)).map((m) => m.text)).toEqual(["of s1 b"]);
  });
  it("is not shown by order or by id, when the app asks so", () => {
    const s = having([info("s1", 0, 1), info("s2", 1, 1)]);
    const ids = (o?: object) => shownOf(s, o).map((x) => x.info.streamId);
    expect([ids(), ids({ startOrder: 1 }), ids({ skipStreamIds: ["s2"] })]).toEqual([["s1", "s2"], ["s2"], ["s1"]]);
  });
  it("asks from further on now and then, and at once when an answer was cut", () => {
    let s = advance(nothingLive("k"), { listed: [info("s1", 0, 1)], rows: [], at: 0 });
    const delta = (i: number) => ({ streamId: "s1", start: i, end: i + 1, parts: [{ type: "start-step" }] });
    s = advance(s, { answer: { deltas: [delta(0), delta(1)], more: true }, rows: [], at: 0 });
    expect([cursorsOf(s)[0]!.cursor, shownOf(s).length]).toEqual([2, 0]);
    const asked = [];
    for (let i = 2; i < 100; i++) {
      s = advance(s, { answer: { deltas: [delta(i)] }, rows: [], at: 0 });
      asked.push(cursorsOf(s)[0]!.cursor);
    }
    expect([...new Set(asked)]).toEqual([2, 34, 66, 98]);
    expect(shownOf(s)).toHaveLength(1);
  });
});
