// In place of the example's: its mock model, with what it says written by the test (`script`), for a real model and a real gateway.
import { mockModel, type MockModelArgs } from "../../src/convex.ts";

type Content = NonNullable<MockModelArgs["content"]>;
export const script: Content[] = [];
const answer = mockModel();
export const languageModel = mockModel({
  doGenerate: async (options) => ({ ...(await answer.doGenerate(options)), content: script.shift() ?? [] }),
  // Word by word.
  doStream: (options) => mockModel({ content: script.shift() ?? [], chunkDelayInMs: 5 }).doStream(options),
});
