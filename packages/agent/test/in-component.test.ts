// #636: a component's references name its own functions. The handles were made from the bare name, which is the app's.
import { anyComponents, defineApp, defineComponent, defineSchema, internalMutationGeneric, mutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { emberTest } from "@freecorps/ember-testing";
import { beforeEach, expect, test } from "vitest";
import { Agent, agent, mockModel, type AgentOptions } from "../src/index.ts";
import { zeroAccessHistory } from "../src/e2ee.ts";

const seen: string[] = [];
beforeEach(() => void (seen.length = 0));

/** The functions of `who`: an agent whose model and `onUsage` say whose they are. */
const lib = (who: string, more: Partial<AgentOptions> = {}) => {
  const model = mockModel([{ text: "hello" }]);
  const a = new Agent(anyComponents.agent, {
    name: who,
    model: { ...model, stream: (r) => (seen.push(`${who} model`), model.stream(r)) },
    action: "lib:generate",
    onUsage: "lib:usage",
    ...more,
  });
  return {
    send: mutationGeneric({ args: { abort: v.optional(v.boolean()) }, handler: (ctx, { abort }) => {
      const threadId = a.createThread(ctx, { userId: "u" });
      a.sendMessage(ctx, { threadId, text: "hi" });
      if (abort) a.abort(ctx, { threadId });
      return threadId;
    } }),
    generate: a.action(),
    usage: internalMutationGeneric({ args: { threadId: v.string(), messageId: v.string(), userId: v.any(), agentName: v.any(), model: v.any(), provider: v.any(), usage: v.any() }, handler: () => void seen.push(`${who} usage`) }),
  };
};
const world = (more?: (who: string) => Partial<AgentOptions>) => {
  const outer = defineComponent({ name: "outer", functions: { lib: lib("component", more?.("component")) } }).use(agent);
  const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { lib: lib("app", more?.("app")) }, app: defineApp().use(agent).use(outer) });
  return async (fn: string, args = {}) => {
    seen.length = 0;
    await t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(fn), args));
    await t.finishScheduled();
    return [...seen];
  };
};

test("in a component: the generation and onUsage are the component's, not the app's of the same names", async () => {
  const send = world();
  expect(await send("@outer/lib:send")).toEqual(["component model", "component usage"]);
  expect(await send("lib:send")).toEqual(["app model", "app usage"]);
});

test("in a component: what an abort leaves to seal is sealed by the component's action", async () => {
  const { publicKey } = generateHpkeKeyPair(HPKE_CLASSIC);
  const send = world((who) => ({
    zeroAccessHistory: zeroAccessHistory({ key: () => (seen.push(`${who} key`), { scope: "user:u", epoch: 1, wkm: "hpke-x25519", publicKey }) }),
  }));
  expect([...new Set(await send("@outer/lib:send", { abort: true }))]).toEqual(["component key"]);
  expect([...new Set(await send("lib:send", { abort: true }))]).toEqual(["app key"]);
});

test("in a component: a reply asked for before the upgrade stays as it was, since its stored action is the app's, which does not have the message", async () => {
  const outer = defineComponent({ name: "outer", functions: { lib: lib("component") } }).use(agent);
  const t = emberTest({ schema: defineSchema({ tables: {} }), modules: { lib: lib("app") }, app: defineApp().use(agent).use(outer) });
  const inner = "&@outer/@agent/lib:";
  const mutate = (fn: string, args = {}) => t.run((ctx) => ctx.runMutation(unsafeRef<"mutation">(fn), args));
  const threadId = (await mutate(`${inner}createThread`, {})) as string;
  // Its row, as `sendMessage` in the component wrote it: bare handles, which are the app's functions.
  const { responseId: messageId } = (await mutate(`${inner}send`, { threadId, prompt: { parts: [{ type: "text", text: "hi" }] }, generate: { action: "&lib:generate", onUsage: "&lib:usage" } })) as { responseId: string };
  const status = async () => ((await t.run((ctx) => ctx.runQuery(unsafeRef<"query">(`${inner}getMessage`), { messageId }))) as { status: string }).status;
  await t.finishScheduled();
  expect([seen, await status()]).toEqual([[], "pending"]); // it was never answered: neither function changes halfway
  await mutate(`${inner}abort`, { threadId });
  expect(await status()).toBe("aborted");
});
