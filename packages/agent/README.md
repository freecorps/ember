# @freecorps/ember-agent

AI assistants for Ember apps, as a component. You get threads and messages stored in the caller's shard, responses
streamed to every live client through ordinary reactive queries, tool calls, and token usage tracking. Models can
be Workers AI (`env.EMBER_AI`, optionally through an AI Gateway) or any Vercel AI SDK model your app passes in.
The `ai` package is not a dependency: only [`/convex`](#coming-from-convex) needs it, and an app that uses that entry installs it.

## Setup

```ts
// ember/ember.config.ts
import { agent } from "@freecorps/ember-agent";
export default defineApp().use(agent);          // ember deploy binds Workers AI as EMBER_AI ({ config: { workersAi: false } } to skip)
// full-text search (searchMessages, contextOptions.searchOtherMessages) is opt-in: .use(agent, { config: { search: true } })

// ember/assistant.ts
import { Agent, tool, vStreamArgs, workersAi } from "@freecorps/ember-agent";
import { components, internalMutation, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";

export const assistant = new Agent(components.agent, {
  name: "support",
  model: workersAi("@cf/meta/llama-3.3-70b-instruct-fp8-fast"),      // or openai("gpt-5"), anthropic(...) from the AI SDK
  instructions: "You help users with their orders. Be brief.",
  tools: {
    lookupOrder: tool({
      description: "Finds an order by id",
      args: { orderId: v.string().describe("Like A-1") },
      handler: (ctx, { orderId }) => ctx.runQuery(internal.orders.get, { orderId }),
    }),
  },
  maxSteps: 5,
  action: internal.assistant.generate,                                 // the export below
  onUsage: internal.assistant.usage,                                   // optional
});

/** Runs the model (an internalAction): streams, calls tools, records usage. */
export const generate = assistant.action();

export const send = mutation({
  args: { threadId: v.string(), text: v.string() },
  handler: (ctx, a) => {
    mustOwn(ctx, a.threadId);                                          // access control is yours (below)
    return assistant.sendMessage(ctx, a);                              // saves the prompt + schedules the response, atomically
  },
});

export const messages = query({
  args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs },
  handler: (ctx, a) => {
    mustOwn(ctx, a.threadId);
    return assistant.listMessages(ctx, a);
  },
});
```

```tsx
// client
import { useSmoothText, useThreadMessages } from "@freecorps/ember-agent/react";

const { results, status, loadMore } = useThreadMessages(api.assistant.messages, { threadId }, { initialNumItems: 20 });
// results: oldest first; a message being written has `streaming: true` and its text so far
function Bubble({ m }) {
  const [text] = useSmoothText(m.text, { startStreaming: m.streaming });
  return <p>{text}</p>;
}
```

## How a response runs

1. `sendMessage` (in your mutation) writes the user message, an assistant message in `pending` status, and a job
   for your `generate` action, all in the same transaction. If the mutation fails afterwards, none of them exist.
2. The action moves the message to `streaming` and claims it with a fresh run id. It loads the context window and
   calls the model.
3. While text (and, for models that expose it, reasoning) arrives, it writes **deltas** in small batches: every `streaming.throttleMs` (200 ms by default) or
   `maxChars` (4000) characters, at most one write in flight: the stream is not paused by it, and text that arrives
   meanwhile joins the next batch. Deltas are rows of their own, so the message row is untouched while it streams.
   A live `listMessages` subscription gets each batch as one inserted row through the rowdiff/vdiff patches.
   Measured (`test/workerd`): about 234 bytes per delta patch frame, envelope included. That cost is fixed, plus
   the new text, however long the answer gets. The message row changes once, when the step finishes, and that
   final patch was 739 bytes for a 77-character answer with a tool step.
   Deltas are compacted as they arrive: every 16th batch merges the 15 rows before it into one (every 256th merges
   those), so a re-run of the live query reads at most 15 rows per level, not every batch so far (300 batches:
   ~4.5k rows read in total instead of ~45k). The merging patch carries the merged text once.
4. When the step finishes, its final parts and usage are saved and the deltas are deleted. The `onUsage` mutation
   runs in that same transaction.
5. If the model asked for tools, the action validates the arguments and runs the handlers concurrently (`ctx.runQuery`,
   `runMutation`, `runAction`, and the thread, message and user ids). It saves a `tool` message with the results,
   then runs the next step. This repeats up to `maxSteps` model calls.

**Statuses:** `pending` → `streaming` → `success` | `failed` | `aborted`.
- **Model errors:** a call that fails **before its first delta** with 429 or 5xx (or an error marked `isRetryable`,
  as AI SDK errors are) is retried, waiting `Retry-After` when the error has one: `retry: { maxAttempts: 3,
  initialBackoffMs: 500, maxBackoffMs: 20_000 }` by default, `retry: false` to turn it off. After the first delta
  (text, reasoning or a tool call) the step is not repeated: the message becomes `failed` with `error`, and the text
  streamed so far is kept. `assistant.retry(ctx, messageId)` runs it again.
- **Tool errors:** a throw, an unknown tool or invalid arguments become a `tool-result` with `isError: true`. The
  model sees it and goes on.
- **Abort:** `assistant.abort(ctx, { threadId } | { messageId })`. A pending response never runs. A streaming one
  keeps its text so far, and the action stops at its next write: every write is fenced by status and run id, and
  the model call gets an `AbortSignal`.
- **Duplicate deliveries:** actions are at-least-once, so the same job can arrive twice. The second delivery
  finds the message no longer `pending` and does nothing.

## Data model

All tables live in the shard of whoever calls, next to the app's tables:

| Table | Contents |
|---|---|
| `threads` | `userId`, `title`, `summary`, `status` (active/archived), `metadata`, `usage` totals |
| `messages` | `order` (one per prompt), `stepOrder`, `role` (user/assistant/tool/system), `parts`, `text`, `status`, `model`, `provider`, `usage`, `finishReason`, `error` |
| `deltas` | `message`, `seq`, `text`, `reasoning`: batches of text (and reasoning) still being streamed |

Two replies to one prompt (`sendMessage` without a new one, while the first still runs) have the same `order`, and take
turns in it: each step gets the next free `stepOrder`, so the steps of one may stand between those of the other. The model
is always given a tool's results right after the step that called it, and never a step's call without its result (it is
still running, or was stopped). Messages that your app saved are given as they are, in the order they were saved.

**Parts:**
- `text` and `reasoning`
- `tool-call` (`toolCallId`, `toolName`, `args`)
- `tool-result` (`result`, `isError`)
- `file` (`file: v.file()`, `mimeType`, `filename`). Files are refcounted like any `v.file()` field and reach
  the model as short-lived URLs.

`text` has a full-text index (`searchMessages`, and the optional context search) only when the component is installed
with `{ config: { search: true } }` (since 0.10). Without it no FTS5 index exists, so message writes cost no FTS rows,
and `searchMessages` fails with `ValidationError` (an agent with `searchOtherMessages` there gets its step `failed`
with that error, before it streams). An install that searched before sets the option in the deploy that
upgrades: it is the same index, so nothing is rebuilt; turning it on later backfills it.

## Context

`contextOptions.recentMessages` (default 20) sets how many messages of the thread before the prompt are sent.
Failed messages are skipped, and a tool exchange is never cut in half.

`searchOtherMessages: { limit }` also sends older messages of the thread that match the prompt, using the FTS5
`searchIndex` (needs `{ search: true }`). Vector search is not offered: the component's tables would need an embedding model and dimensions
fixed at install. Use your own `vectorIndex` in a tool if you need it.

## Zero-access history: `@freecorps/ember-agent/e2ee`

```ts
import { zeroAccessHistory } from "@freecorps/ember-agent/e2ee";
const assistant = new Agent(components.agent, { ..., zeroAccessHistory: zeroAccessHistory({ key: (ctx, { threadId }) => ctx.runQuery(internal.keys.threadKey, { threadId }), requireSealed: true }) });
```

What `key` answers decides:

| `key` | the thread |
| --- | --- |
| `{ scope, epoch, wkm, publicKey }` | sealed to that key |
| `{ sealed: false }`, with no field of a key beside it | in clear: the app says so |
| `null` ("no key") | an error with `requireSealed: true`; without it in clear, with one warning in the log per isolate and agent |
| a throw | an error with `requireSealed: true`; without it the reply is generated, and in clear until a later run seals it |
| nothing (a forgotten `return`), a key that nothing can be sealed to, or anything else | an error |

**Set `requireSealed`**, above all when `key` asks a query of your app, as above: a query with a forgotten `return`
answers `null` to `ctx.runQuery`.

It is asked before the model is called. After one of these errors the model is not called and no answer is saved: the
message fails with `NO_SEAL_KEY`, the action fails, and `onSealError` gets the reason (`"hook"`). The runtime runs an
action that failed again (after about a second, 5 attempts by default): each attempt asks `key` anew, and one that gets a
key generates the reply, so the message goes from `failed` to `streaming`. Not when another message was saved in the
thread since: that reply stays failed, and `retry` runs it once `key` is right. `abort` stops it between two attempts too. A run that ends with `NO_SEAL_KEY` seals
nothing: the refused **prompt**, which is in the thread since `sendMessage`, before any `key` is asked, and the other
finished messages of the thread that are not sealed yet wait in clear for the next run that has the key, or `sealTurn`
(either may seal the prompt before the `retry`, which is then refused as below). The first token waits for `key`: keep its lookup fast. It is asked again when the turn is sealed, and
`null` then, after a key at the start, is reported and fails the action too.

When a turn finishes (success, failure or abort), each of its messages is sealed to the thread's scope **public** key
(`hpke-*`) into `sealed`: text, parts and `error`; `text` becomes empty, `error` leaves the row and `parts` keeps only
its file parts (their refcounts). The client opens them with `openAgentMessage(message, { key, scope, shard })` (it
returns `error` too). `retry` of a turn already sealed is refused (returns false): the server cannot read its prompt, so the
client opens it and sends it again; a turn still in clear retries as usual and is sealed when it ends. Every run seals
**every** finished message of the thread still in clear, not only its own turn, but never a turn still running (its
prompt is what its next step reads) nor the thread's last turn while nothing answered it yet (`saveMessage`, then
`sendMessage` without a prompt: it is sealed once answered), and `assistant.abort` schedules one run of **that**
Agent's action to seal the aborted turns (never the action of a stopped row: a thread can hold rows of an Agent
without `zeroAccessHistory`, whose action does not seal). A saved message is a turn of its own that only a generation step answers, whatever its `role` (a
saved `assistant` message too). One call seals at most 1,000 messages (20 batches of 50), newest turn first. A batch
also stops at 8 MiB of plaintext to seal (always at least one message), so 50 rows of 2 MiB never sit in one isolate.
Each batch reads at most 51 candidate rows not sealed yet (index `by_thread_seal` over `sealedAt`, in pages of 8),
however long the thread's finished turns are (a turn of hundreds of tool steps costs the same as one of two); the turns
it must skip (still running, the unanswered last one) are jumped over by `order` range without reading them. What does
grow is one read per running message of the thread (pending or streaming: one per queued `sendMessage`), plus two
index probes of the last turn. A thread's sealed history is never read again, and a thread with more in clear (one that
ran for long before `zeroAccessHistory` was turned on) is sealed over the next runs, or by calling `assistant.sealTurn`
again. It returns how many messages it took out of clear (sealed, or dropped as unsealable). A `0` means nothing was
sealed by this call, not that the thread is clean: nothing sealable is left, or the `key` hook answered `null` or `{ sealed: false }`, or every
row changed meanwhile, or `by_thread_seal` is still backfilling (`IndexNotReady`, the deploy that added it). Call it
again later (a cron) in the last three cases. Label these threads **zero-access, never E2EE** (`AgentMessage.zeroAccess`).

The key is the thread's: `key` gets the thread's id and its stored owner (the thread's `userId`), never the `userId`
override of one message (`sendMessage({ userId })` keeps it on that turn's rows only). Every message of a thread is
sealed to the thread's key.

**Turning it on for existing threads.** The first run of a thread seals what that thread already holds in clear.
A row that cannot be sealed (see **Size** below: too large sealed, or file ids an envelope cannot bind) is **dropped,
irreversibly**: its text, parts (but its file parts) and `error` are deleted, not moved anywhere. Turning
`zeroAccessHistory` off again does not bring them back (nor does it unseal what was sealed: only a client with the
scope's private key opens it). A first run that succeeds proves nothing: during the `by_thread_seal` backfill (the
deploy that adds it) a run seals nothing and succeeds, and a later run, once the index is ready, can then drop
content. Export or trim such threads before you turn it on if their content matters.

**Size.** A sealed row holds the canonical JSON of its content (`encodeJsonStable`: quotes, backslashes and newlines
double, control characters take six bytes) plus the envelope (about 3 KB). It must fit the 2 MiB document limit, and
`sealToPublicKey` refuses more than 2 MiB of plaintext. So a row that fits in clear may not fit sealed: about 2 MiB of
plain text (it is in `text` and in its text part), or about 1.4 MB of quotes. With `zeroAccessHistory`:
- a prompt (`sendMessage`, `saveMessage`) whose sealed form would not fit is refused: `DocumentTooLarge` with the message
  `SEAL_TOO_LARGE` (exported), and nothing is saved. The check measures the row exactly as the engine and the sealer do
  (without `_id`/`_creationTime`): the largest prompt it accepts is sealed, never dropped later;
- **file ids.** An envelope binds at most 256 distinct file ids (`E2EE_LIMITS.files`), each a well-formed string of 1 to
  128 characters with no `,` nor U+0000. A prompt with more (repeating an id does not count twice), or with an id
  outside that rule, is refused: `ValidationError` with `SEAL_FILES` (exported);
- a model step or tool results that would not fit fail their step (`status: "failed"`, `error: SEAL_TOO_LARGE`, nothing
  of their content kept) and the run stops. A `fail` or an `abort` first cuts an oversized reason (to 1,000
  characters) and keeps the streamed text when that is enough; otherwise it drops the streamed text too (its `error`
  then ends with `SEAL_TOO_LARGE`);
- a step mutation that throws (`finishStep`, `toolResults`: a lost RPC, a tool result the engine refuses, such as JSON
  nested 6,000 deep) fails its step through `fail`, like a model error (when the step is still this run's; otherwise
  the error is rethrown), and the turn is then sealed: a step is never
  left `streaming` by its own run. This holds without `zeroAccessHistory` too;
- **a project `documentSize` below 2 MiB.** The component cannot read the project's limit, so the checks above assume
  2 MiB. A step the engine then refuses (`finishStep`, `toolResults`, `fail`, `abort`: say a 40,000-character answer,
  stored in `text` and in its part, under a 64 KiB limit) is written again without its content (`status: "failed"`,
  or `"aborted"`; only its file parts; `error: MESSAGE_TOO_LARGE`, after the abort or fail reason), with or without
  `zeroAccessHistory`, never left `streaming`. Smaller answers are unchanged;
- a row already in clear that cannot be sealed (saved before `zeroAccessHistory` was on, a custom `seal` hook's larger
  envelope, a project with a lower `documentSize`, more than 256 file ids) is **dropped** by the sealer. Its content
  leaves the row (empty `text`, only its file parts, no `error`), it is marked `unsealable` (`"too-large"`, or `"files"`
  for file ids an envelope cannot bind), and it is never picked again. The
  rest of the thread keeps being sealed. Zero-access keeps no plaintext forever, and dropping is the price of that.
  `AgentMessage.unsealable` is set (with `zeroAccess: true`, no `sealed`), and `openAgentMessage` returns a placeholder
  for it (`{ text: "", parts: <its file parts>, unsealable }`): show it as such. Its turn cannot be retried, and it
  gives the model no context;
- the `seal` hook runs once per message. A message it cannot seal (it throws, or returns anything but an `hpke-*`
  envelope for the thread's key: mode, scope, epoch, and `files` exactly the message's file ids) stays in clear alone.
  The call goes on past it (it is not offered to the hook again in that call), the rest of the thread is written, and
  the action then fails with the hook's error (also when the component's write of that batch then fails: the hook's
  failure is reported first). The call moves a cursor past the turns it went through (an `order` range of
  `by_thread_seal`: what is above it is never read again), so any number of failing newer messages never hides the
  older sealable ones. When a call runs out of batches (20) with failures behind it, the cursor is kept on the thread
  (`threads.sealResume`, in `_json`: no column, no index) and the next call resumes there; once that pass reaches the
  thread's oldest turn it clears the cursor and seals from the newest turn again (the failing ones are retried). One
  turn with more than 50 messages the hook cannot seal is passed whole (its other messages wait for a pass that
  starts above it). A hook that fails on every message (the key service down) seals nothing until it is fixed. The
  hook gets a copy of `files`: its envelope is checked against the message's own ids.

**Seeing failures.** Every sealing failure is logged with the prefix `agent: zero-access seal failed`, and passed to
`zeroAccessHistory({ key, onSealError })` as `{ reason: "hook" | "component" | "too-large" | "files", error, threadId?, messageIds }`
(a throw of `onSealError` is logged and ignored). A failure that repeats on every run therefore shows up there.

Limits:
- the model provider and the Worker see the prompt and the answer in transit;
- while the turn runs, the prompt, the deltas and the answer are in clear in the shard; point-in-time recovery (30 days)
  and FTS segments not yet merged may keep them for a while;
- a turn whose run never got to seal (the isolate died or hit the CPU limit, a deploy landed mid-stream, the `key`
  lookup threw or answered `null`, an abort through `components.agent.lib.abort` directly instead of `assistant.abort`)
  stays in clear **until the next run of that thread**. For threads that may get no next turn, call
  `assistant.sealTurn(ctx, messageId)` from your own action (a cron);
- **a run whose action died mid-stream** (evicted, crashed, a deploy) leaves its step `streaming`: a redelivery of its
  job does not resume it. Every sealing pass (each run's, and `assistant.sealTurn`) first aborts the thread's steps
  whose run started more than `maxRunMs` ago (`zeroAccessHistory({ maxRunMs })`, default 1 hour: `error:
  RUN_EXPIRED`, the streamed text kept) and then seals them. Until then (up to `maxRunMs`, then the next pass) that
  turn is in clear. Keep `maxRunMs` above your longest run (all its steps and tool calls): a live run past it loses
  its steps. `assistant.abort` seals it at once;
- **a step whose generation never starts** (its job's last attempt failed before the run started) stays `pending`.
  The same pass aborts it (`RUN_EXPIRED`) and seals its turn once the scheduler says its job ended without starting
  it (`failed`, `success` or `canceled`), or, when the scheduler no longer knows the job (past its retention), once the
  row is older than `maxRunMs` + `PENDING_GRACE_MS` (1 hour). A step still queued is never touched;
- a seal that fails after the generation failed is logged and never replaces the generation's error (a step failure the
  agent records without throwing counts as failed too: a model error saved by `fail`, a step refused as too large, a
  step `start` failed, such as `contextOptions.searchOtherMessages` on an install without search); after a
  successful generation only an error of your `zeroAccessHistory` hooks (`key`, `seal`) is the action's (a hook that
  throws a non-object is wrapped in an `Error` with it as `cause`), and one of
  the component's own query or mutation (a read limit, a lost RPC) is logged: a failure that would repeat on every run
  never fails a successful generation. Either way the next run of the thread seals what this one left;
- **the `by_thread_seal` backfill window.** The deploy that adds `by_thread_seal` (this release: `addColumn sealedAt` +
  `createIndex`) backfills it on shards that already have messages; until the backfill finishes, runs seal nothing (no
  error) and the turns of that window stay in clear, then the first run after it seals them. Turning
  `zeroAccessHistory` on in that same deploy starts sealing only once the index is ready;
- thread `title`, `summary` and `metadata`, message `metadata`, `usage`, `model` and statuses stay in clear: do not put
  secrets there (or seal them yourself);
- sealed messages give the model no context in later turns: the client opens them and resends what the model should see;
- file parts (uploads) stay as they were (encrypt them with `@freecorps/ember-e2ee/files` before attaching).

## Models

- `workersAi(model, { binding?, gateway?, stream?, maxTokens?, temperature? })`. By default it reads
  `ctx.env.EMBER_AI`. Locally that binding only exists with `ember dev --remote`. Workers AI documents tool calls
  on the non-streamed response, so a step that offers tools is not streamed unless you set `stream: true`.
- An AI SDK `LanguageModel` (specification v1, v2 or v3), passed as `model` or wrapped with `aiSdk(model,
  settings)`. Only `doStream` is used: the agent runs the tool loop itself.
- `defineModel({ stream } | { generate })` for anything else, and `mockModel(steps)` for tests (scripted text and
  reasoning deltas, tool calls, usage and errors with a status / `Retry-After`).
- `withRetry(model, retryOptions)`: the retry wrapper the agent uses, for your own calls.

**Reasoning.** Models that expose their reasoning stream it as `reasoning-delta` events: AI SDK reasoning parts
(v1 `reasoning`, v2/v3 `reasoning-delta`), Workers AI `reasoning_content` deltas (OpenAI-style chunks) and a leading
`<think>…</think>` (DeepSeek R1 style). It goes into the same delta rows as the text (`reasoning` column), so a live
subscription sees it grow; the finished message keeps it as a `reasoning` part (a failed or aborted one too).
`useThreadMessages` / `withStreams` give each message a `reasoning` string.

## Structured output: `generateObject`

```ts
const recipe = v.object({ title: v.string(), minutes: v.number(), tags: v.optional(v.array(v.string())) });
// in an action: one model call, nothing saved to a thread
const { object } = await assistant.generateObject(ctx, { schema: recipe, prompt: "a quick soup" });
// object: { title: string; minutes: number; tags?: string[] }
// or with any model: generateObject(workersAi("@cf/..."), { schema: { city: v.string() }, prompt, env: ctx.env })
```

The validator's JSON Schema (`toJsonSchema` of `@freecorps/ember-values`, without the wire-only `$float` branch) goes
to the model as its response format (AI SDK `responseFormat` / v1 `object-json` mode, Workers AI
`response_format: { type: "json_schema" }`) and into the system prompt. The answer is parsed (plain, fenced
` ```json `, or the outermost object in the text), defaults are applied, and it is validated: a mismatch throws
`ObjectGenerationError` with the model's `text` and the failing `path`. Retries before the first delta apply.

## Usage, billing and rate limits

Usage is recorded on three levels:
- every assistant step stores its `usage` (`inputTokens`, `outputTokens`, `totalTokens`);
- every thread stores the sum;
- `onUsage` gets a `UsageEvent` for every step, in the transaction that records it.

A throw in `onUsage` is undone and logged, and the step is still saved. With `@freecorps/ember-rate-limit`:

```ts
const limiter = new RateLimiter(components.rateLimit, { tokens: { kind: "token bucket", rate: 50_000, period: HOUR, maxReserved: 1_000_000 } });

export const usage = internalMutation({
  args: { threadId: v.string(), messageId: v.string(), userId: v.optional(v.string()), agentName: v.optional(v.string()),
          model: v.optional(v.string()), provider: v.optional(v.string()), usage: v.object({ inputTokens: v.number(), outputTokens: v.number(), totalTokens: v.number() }) },
  handler: (ctx, e) => {
    if (e.userId) limiter.limit(ctx, "tokens", { key: e.userId, count: e.usage.totalTokens, reserve: true });   // may go negative
  },
});

// in send: refuse while the user's budget is negative
if (!limiter.check(ctx, "tokens", { key: me }).ok) throw new Error("Token budget exhausted");
```

## Access control

The component does not check who is calling. Threads carry a `userId`, and your functions check it before calling
the helpers (`assistant.getThread(ctx, threadId)?.userId === me`). Clients never call component functions directly.

## Concurrency

Each response is one action job on the shard's scheduler. To cap concurrent model calls (an API budget, a
provider's rate limit), throttle in `send` with `@freecorps/ember-rate-limit`. Running the generation through a
bounded pool is a planned follow-up.

## Coming from Convex

`@freecorps/ember-agent/convex` has the names, shapes and types of `@convex-dev/agent` **0.7.14**
([`3d2a7be`](https://github.com/get-convex/agent/tree/3d2a7be81464cb9bdde693d64dd5cc155547b554)) over this package's
threads and messages: threads, messages and their conversion to and from the AI SDK's, the `Agent` class, generation,
tools, tool calls that wait for the user's approval, and replies that clients see while they are written, with the hooks of
`@convex-dev/agent/react` in `@freecorps/ember-agent/convex/react`.

```sh
bun add @freecorps/ember-agent ai@^7.0.129   # and a provider, such as @ai-sdk/openai
```

This entry needs [`ai`](https://www.npmjs.com/package/ai), also in an app that only reads threads: it imports it, and
without it `ember codegen`, `ember dev` and `ember deploy` stop at an error that names `ai`. It is an optional peer of the
package because the main entry never imports it, so your package manager says nothing when it is missing. The Worker of an
app that uses only the data functions holds nothing of it.

```ts
// ember/ember.config.ts                                   // was: convex/convex.config.ts
import { agent } from "@freecorps/ember-agent/convex";
export default defineApp().use(agent);

// ember/threads.ts
import { createThread, listMessages, saveMessage } from "@freecorps/ember-agent/convex";
export const start = mutation({
  args: { text: v.string() },
  handler: (ctx, { text }) => {
    const threadId = createThread(ctx, components.agent, { title: text });
    saveMessage(ctx, components.agent, { threadId, prompt: text });
    return threadId;
  },
});
```

```ts
// ember/support.ts
import { Agent, createTool, stepCountIs } from "@freecorps/ember-agent/convex";
const support = new Agent(components.agent, {
  name: "Support",
  languageModel: openai.chat("gpt-5"),
  instructions: "You answer questions about orders.",
  tools: {
    order: createTool({
      inputSchema: z.object({ id: z.string() }),
      execute: (ctx, { id }) => ctx.runQuery(internal.orders.get, { id }),
    }),
  },
  stopWhen: stepCountIs(5),
});
export const answer = internalAction({
  args: { threadId: v.string(), promptMessageId: v.string() },
  handler: async (ctx, { threadId, promptMessageId }) => {
    await support.generateText(ctx, { threadId }, { promptMessageId });
  },
});
```

In a test, `import agent from "@freecorps/ember-agent/test"` is `@convex-dev/agent/test`: `agent.register(t, name?)`,
for the `convexTest` of [`@freecorps/ember-testing/convex-test`](https://github.com/freecorps/ember/tree/main/packages/testing#readme).

**The data**: `createThread`, `getThreadMetadata`, `updateThreadMetadata`, `saveMessage`, `saveMessages`, `listMessages`,
`listUIMessages`, `toUIMessages`, `toModelMessage`, `docsToModelMessages`, `serializeDataOrUrl`, `extractText`, `isTool`, `sorted`, the validators
(`vMessage`, `vMessageDoc`, `vThreadDoc`, ...) and their types. The component answers under Convex's own names too:
`components.agent.threads` (`createThread`, `getThread`, `listThreadsByUserId`, `updateThread`,
`deleteAllForThreadIdAsync`), `.messages` (`addMessages`, `listMessagesByThreadId`, `getMessagesByIds`, `updateMessage`,
`deleteByIds`, `deleteByOrder`) and `.users` (`listUsersWithThreads`, `deleteAllForUserIdAsync`). The types of the
messages are those of `ai`.

**Generation**: `Agent` (`generateText`, `streamText`, `generateObject`, `streamObject`, `start`, `createThread`,
`continueThread`, `saveMessage(s)`, `saveStep`, `saveObject`, `listMessages`, `fetchContextMessages`, `finalizeMessage`,
`updateMessage`, `deleteMessage(s)`, `deleteMessageRange`, `deleteThreadAsync`, `getThreadMetadata`,
`updateThreadMetadata`), `startGeneration`, `createTool`, `hasSuccessfulToolCall`, `isStepCount`, `stepCountIs`,
`fetchContextMessages`, `fetchContextWithPrompt`, `filterOutOrphanedToolMessages`, `mockModel`, and the options
`contextOptions`, `contextHandler`, `storageOptions`, `usageHandler`, `rawRequestResponseHandler`, `callSettings`,
`providerOptions`, `maxSteps`, `prepareStep`. The model calls and the loop over the steps are the AI SDK's own.

**Streaming**: `saveStreamDeltas` (`true`, or `{ chunking, throttleMs, sendSources, returnImmediately }`) of a
`streamText`, `syncStreams`, `listStreams`, `abortStream`, `vStreamArgs`, `compressUIMessageChunks`,
`deriveUIMessagesFromDeltas`; and in `/convex/react`: `useUIMessages`, `useThreadMessages`, `useStreamingUIMessages`,
`useStreamingThreadMessages`, `optimisticallySendMessage`, `useSmoothText`, `SmoothText`, `toUIMessages`. The hooks take
one option more, `shard`, as `useQuery`.

```ts
// ember/chat.ts
export const listThreadMessages = query({
  args: { threadId: v.string(), paginationOpts: paginationOptsValidator, streamArgs: vStreamArgs },
  handler: (ctx, args) => ({
    ...listUIMessages(ctx, components.agent, args),
    streams: syncStreams(ctx, components.agent, args),
  }),
});
export const answer = internalAction({
  args: { threadId: v.string(), promptMessageId: v.string() },
  handler: async (ctx, { threadId, promptMessageId }) => {
    await support.streamText(ctx, { threadId }, { promptMessageId }, { saveStreamDeltas: true });
  },
});

// web/Chat.tsx
import { useUIMessages } from "@freecorps/ember-agent/convex/react";
const { results, status, loadMore } = useUIMessages(api.chat.listThreadMessages, { threadId }, { initialNumItems: 10, stream: true });
```

**Approvals**: `needsApproval` of a tool (`true`, or a function of the ctx and the input) and `toolApproval` of a call; the
answers `approveToolCall`, `denyToolCall`, `respondToToolCallApprovals` (several of one step, all or none) and
`addToolOutput` (for a tool without `execute`). A step that asks ends the generation. Its UI message has the call as
`approval-requested`, with `approval.id`. The answer is a message, and the generation goes on from its id:

```ts
// ember/files.ts
const files = new Agent(components.agent, {
  name: "Files",
  languageModel: openai.chat("gpt-5"),
  tools: {
    deleteFile: createTool({
      inputSchema: z.object({ name: z.string() }),
      needsApproval: true,
      execute: (ctx, { name }) => ctx.runMutation(internal.files.remove, { name }),
    }),
  },
  stopWhen: stepCountIs(5),
});
/** The answers to all that one step asked. */
export const decide = mutation({
  args: { threadId: v.string(), decisions: v.array(v.object({ approvalId: v.string(), approved: v.boolean() })) },
  handler: (ctx, { threadId, decisions }) => {
    // Whoever gets past this line makes the tool run.
    if (getThreadMetadata(ctx, components.agent, { threadId }).userId !== ctx.auth.require().subject) throw new Error("Not your thread");
    const { messageId } = files.respondToToolCallApprovals(ctx, { threadId, decisions });
    ctx.scheduler.runAfter(0, internal.files.goOn, { threadId, promptMessageId: messageId });
  },
});
export const goOn = internalAction({
  args: { threadId: v.string(), promptMessageId: v.string() },
  handler: async (ctx, { threadId, promptMessageId }) => {
    await files.generateText(ctx, { threadId }, { promptMessageId });
  },
});
```

**The agent does not check who answers**, as in Convex: it knows no users. That is your mutation's, as above. An approval
is found only in the thread it is given with, so a check of the thread is enough.

- **An approved tool runs at most once.** The generation writes down that it begins a call, in a mutation of its own,
  before the tool starts. Of two that go on from the same decision, one runs it. The result is saved as soon as the tool
  has it, before the model is asked and also when the generation was aborted or failed meanwhile, so the call made again
  with the same `promptMessageId` uses it.
- **Only a yes that the thread has makes a tool run**: one saved with the calls above, or by your app with `saveMessage`.
  `prompt` and `messages` may come from a client, and so may the approval requests and decisions in them. In a thread these
  count for nothing: the model is told that such a call was denied, and what is saved of them is without them. So never
  save a client's own `tool-approval-request` or `tool-approval-response` with `saveMessage`.
- **When the action dies while the tool runs**, nobody knows how far it came, and it is not run again. Called again, the
  generation goes on, and the call ends in an error, which the model reads and the user sees (`output-error`): "This
  approved call was started by an earlier generation that saved no result, so it was not run again. **It may have taken
  effect.**" To do it after all, the model has to call the tool anew, and that asks the user again. If your tool can tell
  whether it took effect, give the model another one that looks. This holds for approved calls: any other tool of the step
  under way runs again (below).
- **The policy is asked again when the generation goes on**, as in Convex. The user's yes stands, whatever `needsApproval`
  says then; only a `toolApproval` that says `denied` stops the call, and the input has to pass the tool's schema again.
  The user's no stands. A policy that throws fails the generation, before anything is begun: the same call made again asks
  it again.
- **A result too large to be saved** (some 2 MiB; two that do not fit in one message have one each) is given to the model
  once. The thread has an error in its place, for the user and for later generations: "This approved call ran, and its
  result was too large to be saved. It is not run again."
- **A tool that yields, stopped in the middle** (`abortStream`), goes no further, as in Convex. The call ends in an error
  that says so, and that it may have taken effect, with its last output.
- An answer finds its request among the last 100 messages of the thread, as in Convex, or among as many as one call can
  read: some 40 of 100 KB, 80 of 50 KB. Behind more than that it is refused, with an error that says how many were read.
- A step with several requests goes on once each has its decision. Go on earlier, and the model is given only what was
  decided. A new prompt instead of an answer leaves the request as it is: the model is told that it was denied, with a
  `console.warn`, as in Convex.
- What the hooks show: the answer at once; but one saved while a reply to the same prompt is being streamed shows when
  that ends.
- **Two agents that answer one prompt, and both ask for approval**: when the first one's text comes before the second
  one's result, `listUIMessages` (and `toUIMessages`) gives two UI messages, as in Convex. The first has the second call
  still as `approval-requested`, though it was answered; the second has its output, without its input, and a
  `dynamic-tool` part without a name that carries the answer. So a client that reads the query itself shows a call that
  waits for nobody. An answer sent from there is refused ("was already handled"), and nothing runs twice. Use
  `useUIMessages`, which joins the two messages and shows both calls with their outputs. Without it, take a request as
  open only if no later part has its `approval.id` with `approved` set.

The save that ends a reply deletes its stream, in the same transaction. The hooks read messages and streams by two
queries, and show a reply once and never shorter than it was, whichever of the two answers first, also after a reconnect.
They tell from the field `stream` of a message (`{ streamId, live }`): **a query that maps the messages has to leave it
there**. What is left, first of a reply that goes on after another reply to the same prompt (from a tool's result, say):

- With the field, after a reconnect, when its messages are on two pages: its first step may show twice until the second
  page is answered.
- Without it, over UI messages, for a client that missed all versions between the two replies: the first one shows as
  still being written for up to 5 seconds, or until the second one ends. No text shows twice, but for a step
  of the second one, for a moment as that ends, if the queries answer one after the other.
- Without it, over UI messages, from a query that also leaves out the replies being written: its end shows twice for up
  to 5 seconds.

And a reply that your query leaves out (a failed one, in a list of those that ended well) looks like one that is late:
the hooks show what its stream had said for up to 5 seconds more.

`useStreamingUIMessages` and `useStreamingThreadMessages` show only what is being written, for an app with a list of its
own: a reply is not theirs any more as soon as it ends.

What it costs: a delta writes one row, and one more each 8 KB. It is a row of the last 8 KB said, written again with each
delta, so 6 to 7 KB are written for one of 60 characters, however long the reply. Convex writes a row of its own for each,
of the delta's size, and deletes them all later. A client reads two rows for a delta and gets some 320 bytes. The list of
messages is not read again until a step is saved.

It is the main entry's component with four tables more. `messageDetails`: what an AI SDK message has and Ember's `parts` do
not (a file by its URL or bytes, provider options, sources, citations, approvals). `streams` and `streamChunks`: what is being written. `approvalClaims`: which approved calls were
begun, by id. The main entry's `Agent` works over it, on the
same threads, and sees each message's `parts`, in its lists and in what its model reads: a file by its URL is not in them.
It also sends its model a tool call your app has not answered yet, which some providers refuse: answer it first.

**This entry seals nothing.** In a thread whose history the main entry had sealed (`zeroAccessHistory`), what you save or
generate here is stored in clear, beside the sealed messages.

`streamText` without an `onError` is the AI SDK's: it writes the error with `console.error`, and a provider's error may hold
the request, with the messages in it. Give it an `onError` of yours if your logs may not have them.

What is not as in Convex:

| | Convex 0.7.14 | Here |
|---|---|---|
| Where it runs | the deployment's one database | **the shard of the call**: a thread is in the shard that made it |
| In a query or a mutation | every call returns a Promise | every call returns its value (Ember's are synchronous); in an action, a Promise |
| `listThreadsByUserId` | by the thread's creation | by its last activity (`updatedAt`): a message saved or a title changed moves it to the front |
| `idempotencyKey`, `embedding`, `embeddings`, `pendingMessageId`, `failPendingSteps`, `metadata.fileIds` of a save | supported | refused with an error that names it; `status: "pending"` by the validator |
| A file's bytes in a message | over 64 KB, moved to file storage by an action | stay in the message, up to the document limit (2 MiB; over it, `DocumentTooLarge`). Store a large file yourself and save its URL |
| A file saved as base64, in a UI message | its `url` is the bare base64 | a `data:` URL |
| A tool error of JSON with a `bigint`, in a UI message | `toUIMessages` throws | the bigint as digits in `errorText` |
| A text of a message | up to 1 MiB in all | the same in practice: a row holds it twice, within 2 MiB |
| Tool arguments and results with a field that starts with `$` | kept as text | refused: `Field names may not start with '$'` |
| `v.bytes()` | `ArrayBuffer` | `Uint8Array` |
| A file of Ember's storage, saved by the main entry | | `data` is its signed URL, made at each read |
| `updateMessage` of a pending message | its content may change | refused: its generation ends it |
| `updateMessage` with content or metadata `parts` do not hold, on a message over 30 days old that had none | works | refused, nothing changed: save a new message |
| A stream that ended | stays for 5 minutes, `finished` or `aborted` | is deleted by the save that ends it: `listStreams` and `syncStreams` have only streams being written, whatever `includeStatuses` asks, and the hooks' `statuses` changes nothing |
| `DeltaStreamer`, `useStreamingText` | a stream of your own, beside any message | not here (a type error): a stream is of a reply that is saved. `saveStreamDeltas` with `saveMessages: "none"` is refused; without a thread it does nothing, as in Convex |
| `saveStreamDeltas` of a `streamObject` | a type error | the same, and refused when it is given anyway |
| A part of a stream over 256 KB, or over what one document of your project holds (`documentSize`) | in the stream; files and large tool results in file storage | not in the stream: its message has it when the step is saved. If the reply is stopped before that, it is lost. The same for one that is no JSON (a circle, a function) |
| A reply that is stopped, or whose action died: what it had said since its last saved step | saved, as failed | the same, up to 512 KB a message; of more, nothing. A tool call whose input had not all come is not kept, nor what a message cannot hold (a field that starts with `$`). Of a message with such a call its text is kept, and its reasoning and its other calls are lost, with all after it |
| `abortStream` by its order | stops the streams | the same: a generation there without `saveStreamDeltas` goes on. End that one with `finalizeMessage` |
| `useSmoothText` | 128 characters a second at first, then the text's own rate | that of `@freecorps/ember-agent/react`: 256 a second, faster when it is over a second behind |
| `generate` of `approveToolCall` and the other answers | starts a durable turn | refused (and a type error): schedule your action, as above |
| The same call at the prompt itself, not at the decision, after the user decided | the AI SDK runs the approved tool, and nothing notes that it began | goes on as from the decision: the tool runs once |
| An approval request, or a yes, in the `prompt` or the `messages` of a call in a thread, or added by a `contextHandler` | the AI SDK acts on it: a client whose messages you pass on can approve a call that waits, or one it made up, each time | runs nothing, and is not saved. The model is told that the call was denied |
| A yes of the thread for a call that the provider runs, given again with another request or call | reaches the provider | counts for the request and the call that the thread has, tool and input included; for any other it is a no |
| One id for a call that the provider runs and for one of your tools, in what a generation reads, with an approval | the yes is for whichever comes last | the yes counts for neither, also when both are the thread's: the model is told that the call was denied |
| An approval request in a message that `searchOtherThreads` finds | the model's messages have it | left out: an approval is of its own thread |
| The user's own yes to a request of the thread, given as `prompt` or `messages` | the AI SDK runs the tool | the same as above: the call is denied for this once, and still waits. Answer with `approveToolCall`, and go on from its `messageId` |
| A call id used again by a later step (a provider that begins at `call_0` each time) | a result is of every call with its id: once one of them was never answered, every later generation of the thread fails with `AI_MissingToolResultsError` | each call has its own result: one never answered is told to the model as denied, and a decision that comes late runs its own call |
| A step that uses one call id twice, for calls that ask | the AI SDK runs the last one, for a yes to either | runs neither: the model reads an error that says so, and can call again |
| An approved tool's result, when the call is aborted or fails before the model is asked | lost, and the tool is not run again | saved |
| An approved call in a generation with `saveMessages: "none"` | the AI SDK runs the tool, each time | does not run: nothing could be written of it. The model is told that it was denied |
| A tool with `toModelOutput`, approved, whose saved result is used again | `toolResults` of the call has what `execute` returned | has what the model read |
| A `contextHandler` that changes, drops or parts the messages of the approval it goes on from | refused | refused; it may add provider options, and shorten a result |
| `embeddingModel`, `textEmbeddingModel`, `onSaveMessages`, `searchOptions.vectorSearch` | supported | refused with an error that names it |
| `searchOptions.textSearch` | always there | needs the install's `{ config: { search: true } }`; an error without it |
| A text search with many hits it cannot use (pending or failed messages, texts of tool calls, what comes after the prompt) | the first two are left out by the index: it looks at the best 1,024 others | looks at them one by one, best first, as far as one transaction reads: about 400 hits of a few words, 190 of 1,000 characters, 90 of 4,000. One behind more than that is not found |
| An answer to a prompt that had failed | saved as failed, after the model was asked | an error before the model is asked, nothing written |
| A step that ends after its generation was stopped (called again, message deleted) | saved, as failed | not saved: the call throws why it was stopped (a `streamText` with `saveStreamDeltas` just ends, as in Convex) |
| A result your app saved for a call, when a later step uses the same `toolCallId` | goes on with any reply to that prompt that waits on the id | is for the last call before it with that id. Save it with the call's message as its `promptMessageId`, and it is for that call; with any other message than the prompt, it counts for no call here |
| `regenerate`, and a result your app saved for a call of the reply with the prompt, or nothing, as its `promptMessageId` | stays, without its call; goes if it was saved at the prompt under the agent's name, and the call has no `prompt`, `messages`, `output` or `replyKey` | goes with the call, and what answered it too. A message with the result of another reply's call as well stays whole |
| `regenerate`, and a late result your app saved, for a call already answered, with a message of the reply as its `promptMessageId` | replaces nothing: the old reply stays, and the new one is made after it | replaces the reply, and the late result goes with it |
| `regenerate` of a reply too large for one transaction (some 6 MB of messages, or 200 of them) | fails | goes from its end, in several: see below |
| Citations a provider put on an empty text | kept, on an empty text part | dropped; the message's `sources` are kept |
| A tool result over the document limit | moved to file storage | the step cannot be saved, and the generation fails (`DocumentTooLarge`). Of an approved call, whose result is saved by itself: see above |
| An `Agent`'s thread and message methods in a query or a mutation | Promises | values, as above; `fetchContextMessages` only in an action |
| `zeroAccessHistory` | | refused: by this `Agent` when it is made, by the main entry's over this component at the first call: the seal does not cover `messageDetails`. Install `agent` from `@freecorps/ember-agent` to have it, after `purgeDetails` (below) |
| A message the main entry had sealed | | listed with an empty content (`status` as it was); `updateMessage` refuses it, and so does a generation that is to answer it. It is left out of every context |

Of an `Agent`, not here (a type error): `generateAction` and `retryGeneration` (Convex's durable turns), `asTextAction`,
`asObjectAction`, `createThreadMutation`, `asSaveMessagesMutation`, `deleteThreadSync` and those of embeddings.

Not here: `fromUIMessages`, vector search and embeddings, `searchThreadTitles`, `cloneThread`, the playground, the file helpers
(`storeFile`, `getFile`, `guessMimeType`), and the actions `deleteAllForThreadIdSync` and `deleteAllForUserId` (use the
`Async` ones).

**Deletes** take a message's row, its details, what it streamed and its job, together: by ids, by order, a thread, a
user, from `/convex` or from the main entry's `deleteThread`. By ids and by order, they also stop what is being generated
in the orders of the deleted messages (`failed`, "Message deleted"), as in Convex, and drop what it had streamed.

**When an action dies in the middle of a generation.** Nothing calls it again by itself (use a workflow, a workpool, or
your own retry), and its last message stays `pending`. Save the prompt first and generate with its `promptMessageId`: the
same call made again goes on from what was saved.

- Each step is saved once, when it ends: its text and tool calls, and the results of its tools, in one transaction. The
  steps that were saved are not asked again, and their tools do not run again.
- **The step that was under way is lost**: the model is asked for it again, and is paid again. If its tools had run, they
  run again, with new call ids: make their effects idempotent on something of your own, not on `toolCallId`.
- The row the dead call had open is `failed` ("Restarting") once the call is made again. Until then it stays `pending`:
  end it with `finalizeMessage`, or delete it. With `saveStreamDeltas` it ends by itself ten minutes after its last delta
  (`failed`, "Stream timed out"), and has what it had said, as when it is called again before that.
- If all of the answer had been saved, the same call gives it again without the model (`regenerate: true` for another).
- `regenerate: true` deletes the reply first, as in Convex: if the action dies then, the old one is gone. Called again, it
  goes on from the new one's steps; called again after that one ended, it makes another.
- What goes with a reply is what Convex deletes with it: its steps, the messages that answer them, and those that answer
  these (a generation at a tool result's `promptMessageId`), whoever saved them; and, for a call without `prompt`,
  `messages`, `output` or `replyKey`, a message saved at the prompt under the agent's name that is no step of a reply made
  with `promptMessageId`: one your app saved, or the answer of a plain `{ prompt }` call, at the prompt that call saved.
  Another reply to the prompt stays, also with the same `toolCallId`s. A reply that still waits for your app is not replaced.
  A result saved without a `promptMessageId` once the thread has gone on to another prompt is among the messages of that one,
  and is not found here: always give it one.
- A very large reply is deleted from its last message back, a batch a transaction, before the model is asked. A reader may
  see it get shorter meanwhile, never a tool result without its call. If the action dies in between, a job deletes the rest,
  and the same call made before that ends the deletion itself: nothing goes on from half a reply. Go back to the main entry
  or to an earlier release in the middle of it, and the job fails there: what is left of the reply stays, shorter, until you
  delete it or, once forward again, make the same call.
- `finalizeMessage` with `success` on the row a dead call left makes it the reply, an empty one: the same call gives that.
- The dead call, if it was only late, saves nothing more: it throws.
- A call with `prompt` and no `promptMessageId` saves that prompt again each time it is made.

**Going back** to the main entry, or to a release without `/convex` (0.11.2: CI opens a shard with a tool turn and two
replies to one prompt with that release's tables): every thread and message opens as before, without
what `messageDetails` holds, which stays in its table. Where two replies to one prompt took turns, that release does not
know which step a tool's results are of (`toolSteps`): it gives the model that prompt's messages in the order they were
written, as it always did. A reply that was being written stays under way, empty, until
something ends it; what it had said stays in `streams` and `streamChunks`, which that component does not know either.
A message that asked for an approval, or answers one, opens there without that part; the earlier release
runs no approved call, and leaves what was begun in `approvalClaims`. Coming forward, the messages are whole again, with no index to
wait for, and a call that was begun is not run again; a message that was given another answer meanwhile (`retry`) has nothing of the one before. (One case is not told
apart: a failed reply that `updateMessage` had given only a source, and whose `retry` failed again in the very same way,
has that source back.) But a component that
does not know the tables leaves the details of what it deletes or replaces (and rows of `toolSteps`, which are two ids), the streams of what it ends, and loses the
timeout of one that no action writes any more: after coming forward, run this once in every
shard, from a mutation (it goes on in jobs of its own):

```ts
ctx.runMutation(components.agent.messages.purgeOrphans, {});
```

A thread being deleted when you go back goes on being deleted, unless the deletion was given a `limit`. One of a user
(`deleteAllForUserIdAsync`) stops: delete the threads it left, or call it again after coming forward.

**`zeroAccessHistory` and the two components.** Do these around the switch, in every shard:

- *From the main entry to `/convex`*: let the turns of an `Agent` with `zeroAccessHistory` end, or abort them, **before**
  the deploy. One still in flight fails after it with nothing more of its answer stored, but its prompt, and the steps it
  had finished, stay in clear, as `/convex` has no sealer. Go back and retry it, or delete it. A reply that was being
  streamed drops what it had when its run ends, when that run expires (`maxRunMs`, an hour) and its job comes again, when
  its prompt is deleted, or when you abort it with **the same `Agent`**: the `abort` of one without `zeroAccessHistory`
  keeps the text, as it does for its own.
- *From `/convex` to the main entry*: a message written through `/convex` **is not zero-access after the switch**, even
  though the main entry seals its row and says so: its details stay in clear in `messageDetails`, which that component does
  not know. Stop writing through `/convex`, then delete every message's details, and only then deploy the main entry:

```ts
ctx.runMutation(components.agent.messages.purgeDetails, {}); // for good: files by URL or bytes, provider options, sources, and streams (their replies stop)
```

Wait for its jobs (`messages:_purge`) to end. What it leaves is what the main entry sees and seals. One thing more is in the
row of a generated message: a hash of what the call asked for, its `prompt` and `messages` too, from which a guess of them
could be confirmed. The main entry's seal clears it; that of release 0.11.0 or an earlier one does not.
