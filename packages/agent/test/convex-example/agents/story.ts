// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/agents/story.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports.
// See the docs at https://docs.convex.dev/agents/getting-started
import { Agent, createTool, stepCountIs } from "../../../src/convex.ts";
import { components } from "../_generated/api.ts";
import { defaultConfig } from "./config.ts";
import { z } from "zod/v3";

// Define an agent similarly to the AI SDK
export const storyAgent = new Agent(components.agent, {
  name: "Story Agent",
  instructions: "You tell stories with twist endings. ~ 200 words.",
  ...defaultConfig,
  stopWhen: stepCountIs(3),
  tools: {
    getCharacterNames: createTool({
      description:
        "Get the names of characters for the story. Only call this once.",
      inputSchema: z.object({
        count: z.number().describe("The number of character names to get"),
      }),
      execute: async (ctx, input) => {
        return [
          "Eleanor",
          "Henry",
          "Clara",
          "Samuel",
          "Margaret",
          "Jordan",
          "Maya",
          "Lucas",
          "Riley",
          "Aiden",
          "Elira",
          "Kaelen",
          "Seraphine",
          "Thorne",
          "Lyra",
          "Dorian",
          "Isolde",
          "Malachai",
          "Selene",
          "Victor",
        ].slice(0, input.count);
      },
    }),
  },
});
