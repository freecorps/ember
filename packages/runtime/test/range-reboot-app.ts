// Build the same fixed deployment independently in the Worker and in the object role index.
import { defineSchema, defineShard, defineTable, queryGeneric, v } from "@freecorps/ember-server";
import { fixedRangeRpc } from "../src/range-rpc.ts";
import { functionsV1 } from "./app.ts";

export function fixedMap(org: string) {
  return { shard: "org:" + org, generation: 1, version: 1,
    entries: Array.from({ length: 4 }, (_, i) => ({ lo: i * 16384, hi: (i + 1) * 16384, owner: i + 1, epoch: 1 })) };
}

export function restartApp() {
  const time = 1_800_000_000_000, now = () => time;
  const channel = "messages", map = fixedMap(channel);
  const messages = defineTable({ channel: v.string(), body: v.string(), author: v.optional(v.string()) }).shard("org", "channel");
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { messages } });
  const get = queryGeneric({ args: { id: v.id("messages") }, handler: ({ db }, { id }) => db.get(id)?.body ?? null });
  const { send, edit, remove, perChannel } = functionsV1.messages;
  const app = { schema, functions: { messages: { send, edit, remove, get, perChannel } } };
  const deployment: ReturnType<typeof fixedRangeRpc> = fixedRangeRpc(app, map, "v1", {
    queries: ["messages:get"], mutations: ["messages:send", "messages:edit", "messages:remove"],
  }, { verifier: { async verify(subject) { return { subject }; } }, async admit(_who, call) { return call.shard === map.shard; } }, now);
  return { deployment, app, map, channel, time, now };
}
