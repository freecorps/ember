// The parts a stream is made into, against the AI SDK's own reader of the same chunks.
import { parsePartialJson, readUIMessageStream, type UIMessageChunk } from "ai";
import { describe, expect, it, vi } from "vitest";
import { compressUIMessageChunks, messagesOf, NOTHING, partialJson, reduceChunks } from "../src/convex/chunks.ts";

async function theirs(chunks: UIMessageChunk[]): Promise<unknown[]> {
  let last: { parts: unknown[] } = { parts: [] };
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const x of [{ type: "start" } as const, ...chunks, { type: "finish" } as const]) controller.enqueue(x);
      controller.close();
    },
  });
  for await (const m of readUIMessageStream({ stream })) last = m;
  // It gives nothing for the start of a step alone.
  return chunks.at(-1)?.type === "start-step" ? [...last.parts, { type: "step-start" }] : last.parts;
}
/** Without the id later versions of the AI SDK give a text, which `@convex-dev/agent` and a saved message do not. */
const plain = (x: unknown): unknown => JSON.parse(JSON.stringify(x), (_, p: Record<string, unknown> | null) => (p?.type === "text" || p?.type === "reasoning" ? { ...p, id: undefined } : p));
function random(seed: number) {
  let x = seed + 1;
  return (n: number) => ((x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9), Math.floor((((x ^= x >>> 13) >>> 0) / 2 ** 32) * n));
}

/** Steps as a model and its tools give them, with the text and the tool calls of a step mixed. */
function reply(rnd: (n: number) => number): UIMessageChunk[] {
  const out: UIMessageChunk[] = [];
  let id = 0;
  const meta = () => (rnd(3) ? {} : { providerMetadata: { p: { n: rnd(100) } } });
  for (let step = 0; step <= rnd(4); step++) {
    out.push({ type: "start-step" });
    const lanes: UIMessageChunk[][] = [];
    for (let i = 0; i <= rnd(3); i++) {
      const kind = rnd(6);
      const n = `x${id++}`;
      if (kind < 2) {
        const [start, delta, end] = kind ? (["reasoning-start", "reasoning-delta", "reasoning-end"] as const) : (["text-start", "text-delta", "text-end"] as const);
        lanes.push([{ type: start, id: n, ...meta() }, ...Array.from({ length: rnd(5) }, () => ({ type: delta, id: n, delta: "ab ".slice(0, 1 + rnd(3)), ...meta() })), { type: end, id: n, ...meta() }]);
      } else if (kind < 5) {
        const tool = { toolCallId: n, toolName: "find", ...(rnd(4) ? {} : { dynamic: true }) };
        const input = { q: ["a", { b: 1.5, c: null }], ok: true };
        const json = JSON.stringify(input);
        const cut = rnd(json.length);
        const start: UIMessageChunk[] = rnd(2) ? [{ type: "tool-input-start", ...tool }, { type: "tool-input-delta", toolCallId: n, inputTextDelta: json.slice(0, cut) }, { type: "tool-input-delta", toolCallId: n, inputTextDelta: json.slice(cut) }] : [];
        const bad = rnd(6) === 0;
        const whole: UIMessageChunk = bad ? { type: "tool-input-error", ...tool, input: "{", errorText: "bad", ...meta() } : { type: "tool-input-available", ...tool, input, ...(rnd(4) ? {} : { title: "Find" }), ...meta() };
        const result: UIMessageChunk[] = bad || !rnd(5) ? [] : rnd(4) ? [...(rnd(3) ? [] : [{ type: "tool-output-available" as const, toolCallId: n, output: "so far", preliminary: true }]), { type: "tool-output-available", toolCallId: n, output: { found: rnd(9) } }] : [{ type: "tool-output-error", toolCallId: n, errorText: "no" }];
        lanes.push([...start, whole, ...result]);
      } else
        lanes.push([
          (
            [
              { type: "source-url", sourceId: n, url: "https://x.test", title: "t" },
              { type: "file", url: "data:text/plain;base64,YQ==", mediaType: "text/plain" },
              { type: "data-weather", id: "w", data: { t: rnd(40) } },
              { type: "source-document", sourceId: n, mediaType: "text/plain", title: "d" },
            ] as UIMessageChunk[]
          )[rnd(4)]!,
        ]);
    }
    while (lanes.some((l) => l.length)) {
      const lane = lanes[rnd(lanes.length)]!;
      if (lane.length) out.push(lane.shift()!);
    }
    out.push({ type: "finish-step" });
  }
  return out;
}

describe("a stream's parts", () => {
  it("are the AI SDK's, however its chunks are cut into deltas and joined", async () => {
    for (let seed = 0; seed < 250; seed++) {
      const rnd = random(seed);
      const chunks = reply(rnd);
      // A stream may also be read before its end.
      const some = rnd(3) ? chunks : chunks.slice(0, rnd(chunks.length + 1));
      let mine = NOTHING;
      for (let i = 0; i < some.length; ) {
        const n = 1 + rnd(6);
        const before = structuredClone(mine);
        const next = reduceChunks(mine, compressUIMessageChunks(some.slice(i, i + n)));
        expect(mine).toEqual(before);
        mine = next;
        i += n;
      }
      expect(plain(mine.parts), `seed ${seed}`).toEqual(plain(await theirs(some)));
    }
  });

  it("have the input of a call so far, as the AI SDK reads it", async () => {
    for (const x of [{ q: 'a "b" \\ \n é', n: [-1.5e3, 12, true, false, null, { a: {} }, []], last: "x" }, ["a", 1], "text", 12.5, null]) {
      const json = JSON.stringify(x);
      for (let i = 0; i <= json.length; i++) {
        const { value } = await parsePartialJson(json.slice(0, i));
        expect([json.slice(0, i), partialJson(json.slice(0, i))]).toEqual([json.slice(0, i), value]);
      }
    }
  });

  it("skip what goes on a part that is not there, a call's too", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { parts } = reduceChunks(NOTHING, [{ type: "text-delta", id: "a", delta: "x" }, { type: "tool-output-available", toolCallId: "t", output: 1 }, { type: "tool-input-delta", toolCallId: "t", inputTextDelta: "{" }, null, { type: "text-start", id: "b" }, { type: "text-delta", id: "b", delta: "y" }]);
    expect(parts).toEqual([{ type: "text", text: "y", state: "streaming" }]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("an id that is used again is of a call of its own", () => {
    const one = (q: string) => [{ type: "start-step" }, { type: "tool-input-available", toolCallId: "a", toolName: "find", input: { q } }, { type: "tool-output-available", toolCallId: "a", output: q }, { type: "finish-step" }];
    const { parts } = reduceChunks(NOTHING, [...one("1"), ...one("2")]);
    expect(parts.filter((p) => p.type === "tool-find").map((p) => [p.input, p.output])).toEqual([[{ q: "1" }, "1"], [{ q: "2" }, "2"]]);
    expect(messagesOf(parts).map((m) => m.role)).toEqual(["assistant", "tool", "assistant", "tool"]);
  });
});
