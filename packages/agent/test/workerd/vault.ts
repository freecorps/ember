/**
 * #638 in workerd: what `zeroAccessHistory`'s `key` may answer, where it asks a query of the app over the real
 * `ctx.runQuery`. The thread's title says what that query gives.
 */
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { anyComponents, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { Agent, mockModel, type AgentModel, type ZeroAccessKeyAnswer } from "../../src/index.ts";
import { zeroAccessHistory } from "../../src/e2ee.ts";

const { publicKey } = generateHpkeKeyPair(HPKE_CLASSIC);
/** A new script for each call: the model says the same each time. */
const model: AgentModel = { provider: "mock", modelId: "mock", stream: (r) => mockModel([{ text: "answer 7741" }]).stream(r) };
const make = (action: string, requireSealed: boolean) =>
  new Agent(anyComponents.agent, {
    name: "vault",
    model,
    action,
    retry: false,
    zeroAccessHistory: zeroAccessHistory({ requireSealed, key: (ctx, { threadId }) => ctx.runQuery(unsafeRef<"query">("vault:keyOf"), { threadId }) as Promise<ZeroAccessKeyAnswer> }),
  });
const loose = make("vault:generate", false);
const strict = make("vault:generateStrict", true);

export const vault = {
  open: mutationGeneric({ args: { gives: v.string() }, handler: (ctx: any, a: any) => loose.createThread(ctx, { title: a.gives }) }),
  send: mutationGeneric({ args: { threadId: v.string(), strict: v.boolean() }, handler: (ctx: any, a: any) => (a.strict ? strict : loose).sendMessage(ctx, { threadId: a.threadId, text: "question 7741" }) }),
  generate: loose.action(),
  generateStrict: strict.action(),
  keyOf: queryGeneric({
    args: { threadId: v.string() },
    handler: (ctx: any, { threadId }: any): any => {
      const gives = loose.getThread(ctx, threadId)?.title;
      if (gives === "key") return { scope: "user:ana", epoch: 1, wkm: "hpke-x25519", publicKey };
      if (gives === "clear") return { sealed: false };
      if (gives === "wrong") return { scope: "user:ana" };
      // (No `return`: what #638 is about.)
    },
  }),
  reply: queryGeneric({
    args: { threadId: v.string() },
    handler: (ctx: any, { threadId }: any) => loose.listMessages(ctx, { threadId, paginationOpts: { numItems: 5, cursor: null } }).page.find((m) => m.role === "assistant") ?? null,
  }),
};
