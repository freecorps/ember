// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/agents/config.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports, and
// without `embeddingModel` (no vector search in this entry).
import { type Config } from "../../../src/convex.ts";
import { languageModel } from "../modelsForDemo.ts";
import { rawRequestResponseHandler } from "../debugging/rawRequestResponseHandler.ts";
import { usageHandler } from "../usage_tracking/usageHandler.ts";

export const defaultConfig = {
  languageModel,
  rawRequestResponseHandler,
  usageHandler,
  callSettings: {
    temperature: 1.0,
  },
} satisfies Config;
