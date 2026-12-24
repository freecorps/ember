// `mergeStreams` (#240) behind a subscription: a page is sent again for a write inside it, in any of its streams, and only then.
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/protocol.ts";
import { connect, is } from "./helpers.ts";

type Patch = Extract<ServerMessage, { t: "patch" }>;
type Snap = Extract<ServerMessage, { t: "snap" }> & { value?: unknown };
interface Page {
  page: Array<{ _id: string; body: string }>;
  isDone: boolean;
  continueCursor: string;
}

describe("merged streams over a WebSocket", () => {
  it("each page is patched by the writes inside it, in any stream", async () => {
    const c = await connect("chat:merged");
    c.send({ t: "hello", clientId: crypto.randomUUID(), protocol: 1 });
    await c.waitFor(is("ready"));
    let mid = 0;
    const mutate = async (fn: string, args: Record<string, unknown>) => {
      const n = ++mid;
      c.send({ t: "mut", mid: n, fn, args });
      await c.waitFor(is("mres", (m) => m.mid === n));
    };
    for (let n = 0; n < 9; n++) await mutate("messages:send", { channel: ["a", "b", "c"][n % 3]!, body: `m${n}` });
    const read = async (qid: number, paginationOpts: object): Promise<Page> => {
      c.send({ t: "sub", qid, fn: "messages:feed", args: { channels: ["a", "b", "c"], paginationOpts } });
      return (await c.waitFor<Snap>(is("snap", (m) => m.qid === qid))).value as Page;
    };
    const bodies = (p: Page) => p.page.map((m) => m.body);
    const first = await read(1, { numItems: 4, cursor: null });
    expect(bodies(first)).toEqual(["m8", "m7", "m6", "m5"]);
    const second = await read(2, { numItems: 4, cursor: first.continueCursor });
    expect(bodies(second)).toEqual(["m4", "m3", "m2", "m1"]);

    // What each write sends: the pages it is in, by their subscription.
    const sent = async (fn: string, args: Record<string, unknown>) => {
      await mutate(fn, args);
      const { changes } = await c.waitFor<Patch>(is("patch"));
      return Object.fromEntries(changes.map((x) => [x.qid, bodies(x.value as unknown as Page)]));
    };
    // (Another channel's is in none: the next patch is of the write after it.)
    await mutate("messages:send", { channel: "other", body: "elsewhere" });
    expect(await sent("messages:send", { channel: "b", body: "new" })).toEqual({ 1: ["new", "m8", "m7", "m6"] });
    expect(await sent("messages:edit", { id: second.page[1]!._id, body: "edited" })).toEqual({ 2: ["m4", "edited", "m2", "m1"] });
    expect(await sent("messages:remove", { id: second.page[0]!._id })).toEqual({ 2: ["edited", "m2", "m1", "m0"] });
    c.close();
  });
});
