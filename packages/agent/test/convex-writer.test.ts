// What `deltaWriter` puts in each delta, and when, whatever the time a write takes.
import type { TextStreamPart, ToolSet } from "ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentComponent } from "../src/convex/component.ts";
import { deltaWriter, optionsOf } from "../src/convex/writer.ts";

type Delta = { start: number; end: number; parts: Array<{ type: string; delta?: string }>; steps: number[] };
let written: Delta[];
let took: number;
const open = (throttleMs = 0) =>
  deltaWriter(
    { runMutation: async (_: unknown, a: { parts?: string }) => (await new Promise((r) => setTimeout(r, took)), a.parts && written.push({ ...a, parts: JSON.parse(a.parts) } as unknown as Delta), {}) } as never,
    { streams: {} } as AgentComponent,
    { streamId: "s", throttleMs, sendSources: false, tools: {}, stop: (e) => expect.unreachable(String(e)) },
  );
const part = (p: object) => p as TextStreamPart<ToolSet>;
const text = (x: string) => part({ type: "text-delta", id: "t", text: x });
beforeEach(() => {
  vi.useFakeTimers();
  written = [];
  took = 10;
});
afterEach(() => void vi.useRealTimers());

it("options without `chunking` cut at the ends of words, and `true` at punctuation too, as in Convex", () => {
  expect([{}, { throttleMs: 0 }, { chunking: undefined }, { chunking: "line" as const }].map((o) => optionsOf(o)!.chunking)).toEqual(["word", "word", "word", "line"]);
  expect(optionsOf(true)!.chunking).toEqual(/[\p{P}\s]/u);
  expect([false, undefined].map(optionsOf)).toEqual([undefined, undefined]);
});

it("what came while a delta was written goes in the next one, also when nothing comes after it", async () => {
  const w = open(50);
  for (const x of ["a", "b", "c"]) w.add(text(x));
  await vi.advanceTimersByTimeAsync(49);
  expect(written.map((d) => d.parts.map((p) => p.delta))).toEqual([["a"]]);
  await vi.advanceTimersByTimeAsync(11);
  expect(written.map((d) => [d.start, d.end, d.parts.map((p) => p.delta).join()])).toEqual([[0, 1, "a"], [1, 3, "bc"]]);
  w.close();
});

it("each step begins a delta", async () => {
  const w = open();
  for (const p of [part({ type: "start-step" }), text("a"), part({ type: "start-step" }), text("b")]) w.add(p);
  w.add(text("c"));
  const done = w.flush();
  await vi.runOnlyPendingTimersAsync();
  await vi.advanceTimersByTimeAsync(100);
  await done;
  expect(written.map((d) => [d.steps, d.parts.map((p) => p.delta ?? p.type)])).toEqual([[[0], ["start-step"]], [[], ["a"]], [[2], ["start-step", "bc"]]]);
  w.close();
});

it("none is larger than a delta may be, and all are there", async () => {
  const w = open();
  for (let i = 0; i < 10; i++) w.add(text(String(i).repeat(100 * 1024)));
  const done = w.flush();
  await vi.advanceTimersByTimeAsync(1000);
  await done;
  expect(written.map((d) => [d.start, d.end])).toEqual([[0, 1], [1, 3], [3, 5], [5, 7], [7, 9], [9, 10]]);
  expect(written.flatMap((d) => d.parts.map((p) => p.delta!)).join("")).toBe(Array.from({ length: 10 }, (_, i) => String(i).repeat(100 * 1024)).join(""));
  w.close();
});

it("a delta the project's documents cannot hold is made again in smaller ones, and a part none can hold is left out", async () => {
  const asked: number[] = [];
  const stop = vi.fn();
  const w = deltaWriter(
    {
      runMutation: async (_: unknown, a: { parts?: string }) => {
        asked.push(a.parts!.length);
        if (a.parts!.length > 2000) throw Object.assign(new Error("too large"), { code: "DocumentTooLarge" });
        written.push({ ...a, parts: JSON.parse(a.parts!) } as unknown as Delta);
        return {};
      },
    } as never,
    { streams: {} } as AgentComponent,
    { streamId: "s", throttleMs: 0, sendSources: false, tools: {}, stop },
  );
  w.add(part({ type: "start-step" }));
  for (const x of "abcdefgh") w.add(part({ type: "text-delta", id: x, text: x.repeat(900) }));
  w.add(part({ type: "text-delta", id: "i", text: "i".repeat(5000) }));
  w.add(part({ type: "text-delta", id: "j", text: "j" }));
  const done = w.flush();
  await vi.advanceTimersByTimeAsync(1000);
  await done;
  expect(stop).not.toHaveBeenCalled();
  expect(written.flatMap((d) => d.parts.map((p) => p.delta?.[0] ?? p.type)).join()).toBe("start-step,a,b,c,d,e,f,g,h,j");
  // Each begins where the one before it ended, and none was asked twice as it was.
  for (const [i, d] of written.entries()) expect(d.start).toBe(written[i - 1]?.end ?? 0);
  expect([written.at(-1)!.end, written.flatMap((d) => d.steps)]).toEqual([11, [0]]);
  const refused = asked.filter((n) => n > 2000);
  expect(new Set(refused).size).toBe(refused.length);
  w.close();
});

it("the error of a call that is not valid is there once, as the AI SDK gives it to a UI", async () => {
  const w = open();
  w.add(part({ type: "tool-call", toolCallId: "1", toolName: "f", input: {}, invalid: true, error: new Error("bad") }));
  w.add(part({ type: "tool-error", toolCallId: "1", toolName: "f", input: {}, error: "bad" }));
  w.add(part({ type: "tool-error", toolCallId: "2", toolName: "f", input: {}, error: "thrown" }));
  const done = w.flush();
  await vi.advanceTimersByTimeAsync(100);
  await done;
  expect(written.flatMap((d) => d.parts.map((p) => p.type))).toEqual(["tool-input-error", "tool-output-error"]);
  w.close();
});
