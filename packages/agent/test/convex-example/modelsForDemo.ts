// In place of the example's: its mock model, with what it says written by the test (`script`), for a real model and a real gateway.
import { mockModel, type MockLanguageModel, type MockModelArgs } from "../../src/convex.ts";

type Content = NonNullable<MockModelArgs["content"]>;
type Chunk = Awaited<ReturnType<MockLanguageModel["doStream"]>>["stream"] extends ReadableStream<infer T> ? T : never;
export const script: Content[] = [];
/** What a stream waits for before the end of a text: a test that looks at it while it is written. */
export const ending: { until?: Promise<void> | undefined } = {};
const answer = mockModel();
export const languageModel = mockModel({
  doGenerate: async (options) => ({ ...(await answer.doGenerate(options)), content: script.shift() ?? [] }),
  // Word by word.
  doStream: async (options) => {
    const { stream, ...rest } = await mockModel({ content: script.shift() ?? [], chunkDelayInMs: 5 }).doStream(options);
    const held = new TransformStream<Chunk, Chunk>({
      async transform(chunk, out) {
        if (chunk.type === "text-end") await ending.until;
        out.enqueue(chunk);
      },
    });
    return { ...rest, stream: stream.pipeThrough(held) };
  },
});
