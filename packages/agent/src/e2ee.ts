/**
 * `@freecorps/ember-agent/e2ee`: zero-access saved history for the agent (docs/design/e2ee.md §9.2 `agent`, PR 8). A
 * separate entry point: an app that does not use it never loads `@freecorps/ember-e2ee` (an optional peer dependency).
 *
 *   const assistant = new Agent(components.agent, {
 *     ...,
 *     zeroAccessHistory: zeroAccessHistory({ key: (ctx, { threadId, userId }) => ctx.runQuery(internal.keys.threadKey, { threadId }), requireSealed: true }),
 *   });
 *
 * What it is and is not: ZERO-ACCESS, never E2EE. The model provider and the Worker see the prompt and the answer in
 * transit (that is how a hosted model works). When the turn finishes, each of its messages is sealed to the thread's
 * scope PUBLIC key (`sealToPublicKey`, `hpke-*`) and its text and parts leave the row: from then on the saved history
 * cannot be read by the server, the database or the dashboard. Before that (while the turn runs) the prompt, the
 * streamed deltas and the answer are in clear in the shard; the shard's point-in-time recovery (30 days) and FTS
 * segments not yet merged may keep them for a while. Sealed messages give the model no context in later turns (the
 * client opens them and resends, in transit, what the model should see). Anyone with the public key, the server
 * included, can seal: `openAgentMessage` reports `provenance: "zero-access"`, never content a member wrote.
 */
import type { E2eeKeyResolver, E2eeOpenKey } from "@freecorps/ember-e2ee";
import { openEnvelope } from "@freecorps/ember-e2ee";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import type { ActionCtx } from "@freecorps/ember-server";
import type { ZeroAccessHistory, ZeroAccessKeyAnswer, ZeroAccessSealError } from "./agent.ts";
import type { MessagePart, MessageRole, Unsealable } from "./component.ts";

/** `AgentOptions.zeroAccessHistory`: `key` gives the thread's scope public key, or `{ sealed: false }` for one in clear (`ZeroAccessHistory.key`). */
export function zeroAccessHistory(o: {
  key: (ctx: ActionCtx, thread: { threadId: string; userId?: string }) => Promise<ZeroAccessKeyAnswer> | ZeroAccessKeyAnswer;
  /** `ZeroAccessHistory.requireSealed`: `null` from `key`, and a throw of it, fail the message before the model is called. */
  requireSealed?: boolean;
  /** Each sealing failure (`ZeroAccessHistory.onSealError`): a hook error, a component error, messages that could not be sealed. */
  onSealError?: (e: ZeroAccessSealError) => void;
  /** `ZeroAccessHistory.maxRunMs`: a run streaming for longer is taken as dead (default 1 hour). */
  maxRunMs?: number;
}): ZeroAccessHistory {
  return {
    key: o.key,
    seal: ({ doc, key, fields, files }) => sealToPublicKey({ doc, scope: key.scope, epoch: key.epoch, wkm: key.wkm, publicKey: key.publicKey, fields, files }),
    // By sealing nothing to it: what refuses a turn (the key's length for its `wkm`, its bytes, the scope) refuses this.
    check: async (key) => void (await sealToPublicKey({ doc: { shard: "check", table: "check", docId: "check" }, scope: key.scope, epoch: key.epoch, wkm: key.wkm, publicKey: key.publicKey, fields: {} })),
    ...(o.requireSealed ? { requireSealed: true } : {}),
    ...(o.onSealError ? { onSealError: o.onSealError } : {}),
    ...(o.maxRunMs !== undefined ? { maxRunMs: o.maxRunMs } : {}),
  };
}

/**
 * Opens a sealed message (`AgentMessage.sealed`) on a client holding the thread scope's private key. `table`: the
 * component's physical messages table (`agent$messages` by default); `shard`: the thread's shard; `scope`: the one this
 * client expects for the thread (from its own context, never from the envelope). Only `hpke-*` opens.
 */
export async function openAgentMessage(
  message: { _id: string; sealed?: unknown; role?: MessageRole; parts?: MessagePart[]; unsealable?: Unsealable },
  o: { key: E2eeOpenKey | E2eeKeyResolver; scope: string; shard: string; table?: string },
): Promise<{ role: MessageRole; parts: MessagePart[]; text: string; error?: string; unsealable?: Unsealable; provenance: "zero-access" }> {
  // A message that could not be sealed (too large, or file ids an envelope refuses) had its content dropped (`AgentMessage.unsealable`): nothing to open, a placeholder
  // (its file parts, empty text) the UI shows as such.
  if (message.unsealable !== undefined && message.sealed === undefined) {
    return { role: message.role ?? "assistant", parts: (message.parts ?? []).filter((p) => p.type === "file"), text: "", unsealable: message.unsealable, provenance: "zero-access" };
  }
  const opened = await openEnvelope({ doc: { shard: o.shard, table: o.table ?? "agent$messages", docId: message._id }, envelope: message.sealed, key: o.key, expect: { scope: o.scope, wkm: ["hpke-x25519", "hpke-x25519-mlkem768"] } });
  const f = opened.fields as { role: MessageRole; parts: MessagePart[]; text: string; error?: unknown };
  return { role: f.role, parts: f.parts, text: f.text, ...(typeof f.error === "string" ? { error: f.error } : {}), provenance: "zero-access" };
}
