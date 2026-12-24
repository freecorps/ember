// A model with its answers written, for tests: `mockModel` of `@convex-dev/agent` 0.7.14. The same makes a finished reply
// come out of the AI SDK again (`generate.ts`).
import type { LanguageModel } from "ai";

export type Model = Extract<LanguageModel, { specificationVersion: "v4" }>;
type Generated = Awaited<ReturnType<Model["doGenerate"]>>;
export type ModelContent = Generated["content"][number];
type StreamPart = Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
type CallOptions = Parameters<Model["doGenerate"]>[0];

export type MockModelArgs = {
  provider?: string;
  modelId?: string;
  supportedUrls?: Model["supportedUrls"] | (() => Model["supportedUrls"]);
  chunkDelayInMs?: number;
  initialDelayInMs?: number;
  /** The answer of every call, or of each in turn (`contentSteps`): a tool's result comes from the tool. */
  content?: ModelContent[];
  contentSteps?: ModelContent[][];
  doGenerate?: Model["doGenerate"];
  doStream?: Model["doStream"];
  providerMetadata?: Generated["providerMetadata"];
  fail?: boolean | { probability?: number; error?: string };
};

const LETTERS = `\n${["A", "B", "C", "D"].map((x) => Array(15).fill(x).join(" ")).join("\n")}\n`;
const USAGE: Generated["usage"] = { inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };

/** `result` as a stream: a text or a reasoning word by word. */
export function streamParts({ content, usage, finishReason, providerMetadata }: Pick<Generated, "content" | "usage" | "finishReason" | "providerMetadata">, error?: string): StreamPart[] {
  const parts = content.flatMap((c, i): StreamPart[] => {
    if (c.type !== "text" && c.type !== "reasoning") return [c as StreamPart];
    const at = { id: `${c.type}-${i}`, ...(c.providerMetadata ? { providerMetadata: c.providerMetadata } : {}) };
    const words = c.text.split(" ").map((word, n) => ({ type: `${c.type}-delta` as const, delta: (n ? " " : "") + word, ...at }));
    return [{ type: `${c.type}-start` as const, ...at }, ...words, { type: `${c.type}-end` as const, ...at }];
  });
  return [{ type: "stream-start", warnings: [] }, ...parts, ...(error === undefined ? [] : [{ type: "error" as const, error }]), { type: "finish", finishReason, usage, ...(providerMetadata ? { providerMetadata } : {}) }];
}

export type MockLanguageModel = Model & { /** What each call was given. */ doGenerateCalls: CallOptions[]; doStreamCalls: CallOptions[] };
export function mockModel(args: MockModelArgs = {}): MockLanguageModel {
  if ([args.content, args.contentSteps, args.doGenerate && args.doStream].filter(Boolean).length > 1) throw new Error("Expected only one of content, contentSteps, or doGenerate and doStream");
  const steps = args.contentSteps ?? [args.content ?? [{ type: "text", text: LETTERS }]];
  const chance = typeof args.fail === "object" ? args.fail.probability : undefined;
  const error = args.fail && (!chance || Math.random() < chance) ? ((typeof args.fail === "object" && args.fail.error) || "Mock error message") : undefined;
  let calls = 0;
  const next = (): Generated => ({
    content: steps[calls++ % steps.length]!,
    finishReason: { unified: error === undefined ? "stop" : "error", raw: undefined },
    usage: USAGE,
    warnings: [],
    ...(args.providerMetadata ? { providerMetadata: args.providerMetadata } : {}),
  });
  const wait = (ms: number | undefined) => (ms ? new Promise((done) => setTimeout(done, ms)) : undefined);
  const model: MockLanguageModel = {
    specificationVersion: "v4",
    provider: args.provider || "mock-provider",
    modelId: args.modelId || "mock-model-id",
    supportedUrls: typeof args.supportedUrls === "function" ? args.supportedUrls() : (args.supportedUrls ?? {}),
    doGenerateCalls: [],
    doStreamCalls: [],
    doGenerate: async (options) => {
      model.doGenerateCalls.push(options);
      if (error !== undefined) throw new Error(error);
      return args.doGenerate ? args.doGenerate(options) : next();
    },
    doStream: async (options) => {
      model.doStreamCalls.push(options);
      if (args.doStream) return args.doStream(options);
      const parts = streamParts(next(), error);
      let at = 0;
      const stream = new ReadableStream<StreamPart>({
        async pull(controller) {
          await wait(at ? args.chunkDelayInMs : args.initialDelayInMs);
          if (at < parts.length) controller.enqueue(parts[at++]!);
          else controller.close();
        },
      });
      return { stream, request: { body: {} }, response: { headers: {} } };
    },
  };
  return model;
}
