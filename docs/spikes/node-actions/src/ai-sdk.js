// AI SDK v7 (`ai`) with the OpenAI, Anthropic and OpenRouter providers against the harness' fake upstreams, plus a
// zod v4 tool schema (what an app's assistant action does: generateText/streamText with tools).
import { generateText, streamText, tool, jsonSchema } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { z } from "zod";
import { serve } from "./_serve.js";

const tools = { lookup: tool({ description: "Looks a thing up", inputSchema: z.object({ q: z.string().min(1) }), execute: async ({ q }) => ({ q }) }) };
async function both(model) {
  const g = await generateText({ model, prompt: "hi", tools, maxRetries: 0 });
  let streamed = "";
  const s = streamText({ model, prompt: "hi", tools, maxRetries: 0 });
  for await (const t of s.textStream) streamed += t;
  return { text: g.text, streamed };
}

export default serve({
  async openai() { return both(createOpenAI({ apiKey: "sk-fake" }).chat("gpt-x")); },
  async openaiResponses() { return both(createOpenAI({ apiKey: "sk-fake" })("gpt-x")); },
  async anthropic() { return both(createAnthropic({ apiKey: "sk-ant-fake" })("claude-x")); },
  async openrouter() { return both(createOpenRouter({ apiKey: "sk-or-fake" }).chat("openai/gpt-x")); },
  async jsonSchemaTool() { return { ok: !!tool({ inputSchema: jsonSchema({ type: "object", properties: { q: { type: "string" } } }) }) }; },
});
