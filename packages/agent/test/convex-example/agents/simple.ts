// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/agents/simple.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports.
// See the docs at https://docs.convex.dev/agents/getting-started
import { components } from "../_generated/api.ts";
import { Agent } from "../../../src/convex.ts";
import { defaultConfig } from "./config.ts";

// Define an agent similarly to the AI SDK
export const agent = new Agent(components.agent, {
  name: "Basic Agent",
  instructions:
    "You are a concise assistant who responds with emojis " +
    "and abbreviations like lmao, lol, iirc, afaik, etc. where appropriate.",
  ...defaultConfig,
});
