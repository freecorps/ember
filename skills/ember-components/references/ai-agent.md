# AI agent and chat

`@freecorps/ember-agent` keeps threads and messages in the caller's shard, runs the model in an action, and streams the answer to
every open client through an ordinary live query. No SSE route, no `ReadableStream` to the browser.

Models: Workers AI (`workersAi("@cf/...")`; `ember deploy` binds it), or any model of the AI SDK that the app installs. Both cost
money per call. The user's API key is a secret: `npx ember env set NAME --env prod`, and `.dev.vars` locally.

<!-- app: components-agent -->

```ts
// ember/ember.config.ts
import { agent } from "@freecorps/ember-agent";
import { defineApp } from "@freecorps/ember-server";

export default defineApp().use(agent);
```

```ts
// ember/schema.ts
import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  tables: { orders: defineTable({ number: v.string(), status: v.string() }).index("by_number", ["number"]) },
});
```

```ts
// ember/errors.ts
import { defineErrors } from "@freecorps/ember-server";

export const errors = defineErrors({ ThreadNotFound: { status: 404 } });
```

```ts
// ember/assistant.ts
import { Agent, tool, vStreamArgs, workersAi } from "@freecorps/ember-agent";
import { paginationOptsValidator, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { components, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { errors } from "./errors";

export const assistant = new Agent(components.agent, {
  name: "support",
  model: workersAi("@cf/meta/llama-3.3-70b-instruct-fp8-fast"),
  instructions: "You help customers with their orders. Be brief.",
  tools: {
    lookupOrder: tool({
      description: "Finds an order by its number",
      args: { number: v.string().describe("Like A-1") },
      handler: (ctx, { number }) => ctx.runQuery(internal.assistant.order, { number }),
    }),
  },
  // Model calls for one answer: each round of tools is one more.
  maxSteps: 5,
  action: internal.assistant.generate,
});

/** Runs the model. `sendMessage` schedules it; do not call it yourself. */
export const generate = assistant.action();

export const order = internalQuery({
  args: { number: v.string() },
  handler: (ctx, { number }) => ctx.db.query("orders").withIndex("by_number", (q) => q.eq("number", number)).unique(),
});

/** The component does not know who may read a thread: each of your functions checks it. */
function owns(ctx: QueryCtx, threadId: string) {
  return assistant.getThread(ctx, threadId)?.userId === ctx.auth.require().subject;
}

export const createThread = mutation({
  handler: (ctx) => assistant.createThread(ctx, { userId: ctx.auth.require().subject }),
});

export const send = mutation({
  args: { threadId: v.string(), text: v.string() },
  handler: (ctx, { threadId, text }) => {
    if (!owns(ctx, threadId)) throw errors.ThreadNotFound();
    // Saves the question and schedules the answer, in this transaction.
    assistant.sendMessage(ctx, { threadId, text });
  },
});

export const messages = query({
  args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs },
  handler: (ctx, args) => {
    // No error of `defineErrors` in this query: `useThreadMessages` does not take one that has them (0.13.4).
    if (!owns(ctx, args.threadId)) throw new Error("Thread not found");
    return assistant.listMessages(ctx, args);
  },
});

export const stop = mutation({
  args: { threadId: v.string() },
  handler: (ctx, { threadId }) => {
    if (!owns(ctx, threadId)) throw errors.ThreadNotFound();
    assistant.abort(ctx, { threadId });
  },
});
```

```tsx
// src/Chat.tsx
import { useSmoothText, useThreadMessages, type UIMessage } from "@freecorps/ember-agent/react";
import { useMutation } from "@freecorps/ember-react";
import { useState } from "react";
import { api } from "../ember/_generated/api";

function Bubble({ message }: { message: UIMessage }) {
  const [text] = useSmoothText(message.text, { startStreaming: message.streaming === true });
  if (message.status === "failed") return <p role="alert">The answer failed: {message.error}</p>;
  return <p data-role={message.role}>{text}</p>;
}

export function Chat({ threadId }: { threadId: string }) {
  // Oldest first. The one being written has `streaming: true` and its text so far.
  const { results } = useThreadMessages(api.assistant.messages, { threadId }, { initialNumItems: 20 });
  const send = useMutation(api.assistant.send);
  const [text, setText] = useState("");
  return (
    <section>
      {results.map((message) => (
        <Bubble key={message._id} message={message} />
      ))}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void send({ threadId, text }).then(() => setText(""));
        }}
      >
        <input value={text} onChange={(event) => setText(event.target.value)} />
      </form>
    </section>
  );
}
```

- Workers AI is not in local `ember dev`: use `ember dev --remote`, which is billed and writes to the real environment (ask first), or a scripted model.
- Never let a client choose the `userId` or the instructions.
- Put a limit on `send` (`@freecorps/ember-rate-limit`): each message costs money. `onUsage` of the agent tells the tokens of each step.
- `searchMessages` needs `.use(agent, { config: { search: true } })`.
- An answer of a fixed shape, with no thread: `assistant.generateObject(ctx, { schema: v.object({ title: v.string() }), prompt })` in an action.
- There is no vector memory. For your own documents: a `vectorIndex` in your schema, read by a tool.
- Coming from `@convex-dev/agent`: `@freecorps/ember-agent/convex` has its names. Do not mix the two entries in one agent.

## Test without a model

`mockModel` is a model with written answers. Give the agent `mockModel([{ text: "Hi" }])` in a test app, or test your functions and
leave the job unrun, as here.

```ts
// test/assistant.test.ts
import { emberTest, expectError } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import * as assistant from "../ember/assistant";
import app from "../ember/ember.config";
import schema from "../ember/schema";

test("a message waits for its answer, and only its owner reads it", async () => {
  const t = emberTest({ schema, app, modules: { assistant } });
  const ana = t.withIdentity({ subject: "ana" });
  const threadId = await ana.mutation(api.assistant.createThread);
  await ana.mutation(api.assistant.send, { threadId, text: "Where is A-1?" });
  const args = { threadId, paginationOpts: { numItems: 10, cursor: null } };
  const { page } = await ana.query(api.assistant.messages, args);
  expect(page.map((m) => [m.role, m.status])).toEqual([["assistant", "pending"], ["user", "success"]]);
  expect(t.scheduled()).toHaveLength(1);
  const bia = t.withIdentity({ subject: "bia" });
  await expect(bia.query(api.assistant.messages, args)).rejects.toThrow("Thread not found");
  await expectError(bia.mutation(api.assistant.stop, { threadId }), api.assistant.stop, "ThreadNotFound");
});
```
