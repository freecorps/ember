// https://github.com/get-convex/agent/blob/3d2a7be81464cb9bdde693d64dd5cc155547b554/example/convex/objects/generateObject.ts
// (@convex-dev/agent 0.7.14; Convex, Inc., Apache License 2.0, ../LICENSE). Changed: the imports (`assert` is node:assert's).
import { action } from "../_generated/server.ts";
import { Agent, createThread } from "../../../src/convex.ts";
import { components } from "../_generated/api.ts";
import { defaultConfig } from "../agents/config.ts";
import z from "zod/v4";
import assert from "node:assert";
import { Output } from "ai";

export const createObject = action({
  args: {},
  handler: async (ctx) => {
    const agent = new Agent(components.agent, {
      ...defaultConfig,
      name: "object-agent",
    });
    const threadId = await createThread(ctx, components.agent);
    const { output: object } = await agent.generateText(
      ctx,
      { threadId },
      {
        prompt: "Generate a plan to make a sandwich",
        output: Output.object({
          schema: z.object({
            summary: z.string(),
            steps: z.array(z.string()),
          }),
        }),
      },
    );
    assert(typeof object.summary === "string");
    for (const step of object.steps) {
      assert(typeof step === "string");
    }
    return object;
  },
});

export const createEnum = action({
  args: {},
  handler: async (ctx) => {
    const agent = new Agent(components.agent, {
      ...defaultConfig,
      name: "object-agent",
    });
    const threadId = await createThread(ctx, components.agent);
    const { output: object } = await agent.generateText(
      ctx,
      { threadId },
      {
        prompt: "Generate a plan to make a sandwich",
        output: Output.choice({ options: ["hello", "world"] }),
      },
    );
    assert(object === "hello" || object === "world");
    return object;
  },
});

export const createArray = action({
  args: {},
  handler: async (ctx) => {
    const agent = new Agent(components.agent, {
      ...defaultConfig,
      name: "object-agent",
    });
    const threadId = await createThread(ctx, components.agent);
    const { output: object } = await agent.generateText(
      ctx,
      { threadId },
      {
        prompt: "Generate a plan to make a sandwich",
        output: Output.array({ element: z.string() }),
      },
    );
    for (const step of object) {
      assert(typeof step === "string");
    }
    return object;
  },
});
