// Tool approvals and the calls an app answers, as `@convex-dev/agent` 0.7.14 decides them: what a step still waits for,
// what an answer may be saved for, and what a model is given of them. Only rules: the component and the action both read
// a step with these. No `ai` here.
import { encodeJsonStable } from "@freecorps/ember-values";
import { EmberError } from "@freecorps/ember-server";
import type { ModelMessage } from "ai";
import { isDynamic, marked } from "./content.ts";
import { clean } from "./steps.ts";
import type { ToolResultOutput } from "./validators.ts";

type Fields = Record<string, unknown>;
export type Part = Fields & { type: string; toolCallId?: string; approvalId?: string };
type Holds = { content: unknown };
export const partsOf = (m: Holds | undefined): Part[] => (Array.isArray(m?.content) ? (m.content as Part[]) : []);
const bad = (message: string) => new EmberError("ValidationError", `agent: ${message}`);

/** What a step waits for the app to send: decisions, by approval id with the call each is about, and outputs, by call id. */
export type Waits = { approvals: Map<string, string>; outputs: Set<string> };
/**
 * What the rows of a step (its own and those after it, in order, only the ones that ended well) leave to the app. A model
 * may use a call's id again: a request or a result is of the last call before it. A call without a result waits for the
 * app's when it asked for nothing, or a policy approved it, as the AI SDK ran nothing for it; one the user approved gets
 * its result from the generation that goes on.
 */
export function stepWaits(rows: readonly (Holds | undefined)[]): Waits {
  type Call = { call?: Part; request?: Part; answered: boolean };
  const calls: Call[] = [];
  const last = new Map<string, Call>();
  const decided = new Map<string, unknown>();
  const open = (id: string, call?: Part) => {
    const c: Call = { ...(call ? { call } : {}), answered: false };
    calls.push(c);
    last.set(id, c);
    return c;
  };
  for (const p of rows.flatMap(partsOf)) {
    const id = String(p.toolCallId);
    if (p.type === "tool-call") open(id, p);
    else if (p.type === "tool-approval-request") (last.get(id) ?? open(id)).request = p;
    else if (p.type === "tool-result" && last.has(id)) last.get(id)!.answered = true;
    else if (p.type === "tool-approval-response") decided.set(p.approvalId!, p.approved);
  }
  const waits: Waits = { approvals: new Map(), outputs: new Set() };
  for (const { call, request, answered } of calls) {
    if (answered) continue;
    if (request && !decided.has(request.approvalId!)) waits.approvals.set(request.approvalId!, request.toolCallId!);
    if (call && !call.providerExecuted && (!request || (request.isAutomatic && decided.get(request.approvalId!) === true))) waits.outputs.add(call.toolCallId!);
  }
  return waits;
}
export const isWaiting = ({ approvals, outputs }: Waits): boolean => approvals.size + outputs.size > 0;

// ------------------------------------------------------------------------------------------------------- answers

export type ToolCallApprovalDecision = { approvalId: string; approved: boolean; reason?: string | undefined };
export type ToolCallOutput = { toolCallId: string; toolName: string; output: ToolResultOutput };
/** An answer is for one of the last messages of its thread: the most that are read to find it, or what one call can read. */
export const LOOKUP = 100;
type Read = Holds & { id: string; order: number; role: string; status: "pending" | "success" | "failed" };

/**
 * The step that `decisions` and `outputs` are for, and the tool message that says them. `rows`: the thread's, the newest
 * first; it returns false when it could not read on. Throws when one of them is for nothing that waits, or they are not all for one step.
 */
export function planAnswers(rows: Iterable<Read, boolean | void>, { decisions, outputs }: { decisions: ToolCallApprovalDecision[]; outputs: ToolCallOutput[] }, threadId: string): { requestId: string; content: Part[] } {
  if (!decisions.length && !outputs.length) throw bad("A batch must contain at least one decision or output");
  const asked = new Set(decisions.map((d) => d.approvalId));
  const called = new Set(outputs.map((o) => o.toolCallId));
  if (asked.size < decisions.length) throw bad("Duplicate approval ids in batch");
  if (called.size < outputs.length) throw bad("Duplicate tool call ids in batch");
  let requestId: string | undefined;
  const isOf = (m: Read) => {
    if (requestId !== undefined && requestId !== m.id) throw bad("Decisions and outputs in one batch must belong to the same request message");
    requestId = m.id;
  };
  const byProvider = new Set<string>();
  const dynamic = new Set<string>();
  const wentOn = new Set<number>();
  const read: Read[] = [];
  let all = true;
  const newest = rows[Symbol.iterator]();
  for (let next = newest.next(); ; next = newest.next()) {
    if (next.done) {
      all = next.value !== false;
      break;
    }
    const m = next.value;
    read.push(m);
    if (m.role === "tool") continue;
    const parts = partsOf(m);
    if (m.status === "failed") {
      const p = parts.find((x) => (x.type === "tool-approval-request" ? asked.has(x.approvalId!) : x.type === "tool-call" && called.has(x.toolCallId!)));
      if (p) throw bad(`${p.type === "tool-call" ? `Tool call ${p.toolCallId}` : `Approval request ${p.approvalId}`} is in a failed step: the model will never see its answer`);
      continue;
    }
    if (m.status === "success") {
      const { approvals, outputs: open } = stepWaits(read.filter((x) => x.order === m.order && x.status === "success").reverse());
      for (const p of parts) {
        const id = p.toolCallId!;
        if (p.type === "tool-approval-request" && asked.has(p.approvalId!)) {
          if (!approvals.has(p.approvalId!)) throw bad(`Approval ${p.approvalId} was already handled`);
          isOf(m);
          if (parts.some((x) => x.type === "tool-call" && x.toolCallId === id && x.providerExecuted)) byProvider.add(p.approvalId!);
          asked.delete(p.approvalId!);
        } else if (p.type === "tool-call" && called.has(id)) {
          if (!open.has(id)) throw bad(`Tool call ${id} ${[...approvals.values()].includes(id) ? "is awaiting approval" : p.providerExecuted ? "is provider-executed" : "was already handled"}`);
          const { toolName } = outputs.find((o) => o.toolCallId === id)!;
          if (p.toolName !== toolName) throw bad(`Tool call ${id} is a call to ${String(p.toolName)}, not ${toolName}`);
          // Its result would come after what the model said without it.
          if (wentOn.has(m.order)) throw bad(`Tool call ${id} was not answered before its step continued`);
          isOf(m);
          if (isDynamic(p)) dynamic.add(id);
          called.delete(id);
        }
      }
    }
    wentOn.add(m.order);
    if (!asked.size && !called.size) break;
  }
  const [missing] = [...[...asked].map((id) => `Approval request ${id}`), ...[...called].map((id) => `Tool call ${id}`)];
  if (missing !== undefined) throw bad(`${missing} was not found in the last ${all ? LOOKUP : read.length} messages of thread ${threadId}${all ? "" : ", which is as much as one call can read"}`);
  return {
    requestId: requestId!,
    content: [
      ...decisions.map(({ approvalId, approved, reason }) => ({ type: "tool-approval-response", approvalId, approved, ...(reason !== undefined ? { reason } : {}), ...(byProvider.has(approvalId) ? { providerExecuted: true } : {}) })),
      ...outputs.map((o) => {
        const part = { type: "tool-result", ...o };
        return dynamic.has(o.toolCallId) ? (marked(part, { dynamic: true }) as Part) : part;
      }),
    ],
  };
}

// --------------------------------------------------------------------------------------- what a model is given

const ROLE: Record<string, string> = { "tool-call": "assistant", "tool-approval-request": "assistant", "tool-approval-response": "tool", "tool-result": "tool" };
const NOUN: Record<string, [added: string, removed: string]> = {
  "tool-call": ["approved tool calls", "call"],
  "tool-approval-request": ["approval requests", "request"],
  "tool-approval-response": ["approval decisions", "decision"],
  "tool-result": ["results for approved tool calls", "result"],
};
/** What a handler may not change of each part. It may add provider options, and cut a result, which makes nothing run. */
const signed = (p: Part): string => {
  const { type, toolCallId, toolName, approvalId, input, inputSchemaInput, isAutomatic, signature, approved, reason, providerExecuted } = p;
  const by = type === "tool-call" ? [toolCallId, toolName, input ?? null, !!providerExecuted] : type === "tool-result" ? [toolCallId, toolName] : type === "tool-approval-request" ? [approvalId, toolCallId, !!isAutomatic, signature ?? null, inputSchemaInput ?? null] : [approvalId, approved, reason ?? null, !!providerExecuted];
  return encodeJsonStable(clean([type, ...by]));
};
const nameOf = (p: Part) => (p.type.startsWith("tool-approval-") ? `approval ${p.approvalId}` : p.toolCallId);
/** The parts of an approval in a context, by its id: its call, request, decision and result. */
const unit = (approvalId: string) => Object.keys(ROLE).map((type) => `${type}:${approvalId}`);

/**
 * The approval each part of a stored context is of. An id used again: a call is of the next request for it that comes
 * before any result, a result of the last call before it. A call no request is for has none, nor has its result.
 */
function owners(messages: readonly Holds[]): Array<Array<string | undefined>> {
  const parts = messages.flatMap((m, i) => partsOf(m).map((p, j) => ({ p, i, j })));
  const of = messages.map((m) => partsOf(m).map((p) => p.approvalId));
  const next = new Map<string, string>();
  for (const { p, i, j } of [...parts].reverse()) {
    if (p.type === "tool-approval-request") next.set(p.toolCallId!, p.approvalId!);
    else if (p.type === "tool-result") next.delete(p.toolCallId!);
    else if (p.type === "tool-call") of[i]![j] = next.get(p.toolCallId!);
  }
  const last = new Map<string, string | undefined>();
  for (const { p, i, j } of parts) {
    if (p.type === "tool-approval-request") last.set(p.toolCallId!, p.approvalId!);
    else if (p.type === "tool-call" && of[i]![j] === undefined) last.delete(p.toolCallId!);
    else if (p.type === "tool-result") of[i]![j] = last.get(p.toolCallId!);
  }
  return of;
}

/** The parts of approvals in a message, as `signed`; undefined when it has none. */
function shapeOf(m: ModelMessage): string | undefined {
  const parts = partsOf(m).filter((p) => p.type in ROLE);
  return parts.length ? JSON.stringify([m.role, ...parts.map(signed)]) : undefined;
}
/**
 * The approval each part a handler gave back is of: the only one its id has in the stored context, wherever the handler
 * put it. An id with several is told by its message, which has to be as a stored one is: the n-th copy is of the n-th.
 */
function givenOwners(messages: readonly ModelMessage[], stored: readonly ModelMessage[], storedOwners: ReturnType<typeof owners>): ReturnType<typeof owners> {
  const byCall = new Map<string, Set<string | undefined>>();
  const shapes = new Map<string, Array<Array<string | undefined>>>();
  for (const [i, m] of stored.entries()) {
    const parts = partsOf(m);
    for (const [j, p] of parts.entries()) if (p.type === "tool-call" || p.type === "tool-result") byCall.set(p.toolCallId!, (byCall.get(p.toolCallId!) ?? new Set()).add(storedOwners[i]![j]));
    const shape = shapeOf(m);
    if (shape !== undefined) shapes.set(shape, [...(shapes.get(shape) ?? []), storedOwners[i]!.filter((_, j) => parts[j]!.type in ROLE)]);
  }
  const copies = new Map<string, number>();
  const lent = (m: ModelMessage, id: string) => {
    const shape = shapeOf(m)!;
    const like = shapes.get(shape);
    if (!like) throw bad(`Continuation context reshapes a message with a reused tool call id ${id}`);
    const n = copies.get(shape) ?? 0;
    copies.set(shape, n + 1);
    return like[n % like.length]!;
  };
  return messages.map((m) => {
    let mine: Array<string | undefined> | undefined;
    let at = -1;
    return partsOf(m).map((p) => {
      if (!(p.type in ROLE)) return undefined;
      at++;
      if (p.approvalId !== undefined) return p.approvalId;
      const ids = byCall.get(p.toolCallId!);
      if (!ids || ids.size < 2) return ids?.values().next().value;
      return (mine ??= lent(m, p.toolCallId!))[at];
    });
  });
}

/**
 * The context of a generation that goes on from decisions. The AI SDK runs the approved calls of the last message, and
 * no provider is sent a request or a decision of a call of ours: the ones to run are put last, once, as a message with
 * the calls and their requests and one with the decisions. Every other approval is its call and its result, or, while
 * it has none, is left out, for it still waits.
 *
 * What runs is what was saved and approved: `messages`, which a `contextHandler` may have made, has to have each part of
 * an approval as `stored` has it, or none of that approval. The ones that go on (`approvalIds`) it has to have.
 */
export function continuationContext(messages: ModelMessage[], approvalIds: ReadonlySet<string>, stored: ModelMessage[]): ModelMessage[] {
  const twice = (part: Part) => bad(`Stored context has more than one ${part.type} for ${nameOf(part)}`);
  const asked = new Map<string, Part>();
  for (const p of stored.flatMap(partsOf)) {
    if (p.type !== "tool-approval-request") continue;
    const first = asked.get(p.approvalId!);
    if (first && signed(first) !== signed(p)) throw twice(p);
    if (!first) asked.set(p.approvalId!, p);
  }
  const requests = new Set(asked.keys());
  const storedOwners = owners(stored);
  const kept = new Map<string, { part: Part; role: string }>();
  const isProviders = (id: string) => !!kept.get(`tool-call:${id}`)?.part.providerExecuted;
  // A provider's call may have no result here: the answer that came after its decision says that it was used.
  const used = new Set<string>();
  const sent = new Set<string>();
  for (const [i, m] of stored.entries()) {
    if (m.role === "assistant") for (const id of sent) used.add(id);
    for (const [j, part] of partsOf(m).entries()) {
      const id = storedOwners[i]![j];
      if (id === undefined) continue;
      const key = `${part.type}:${id}`;
      const first = kept.get(key);
      if (first && signed(first.part) !== signed(part)) throw twice(part);
      if (!first) kept.set(key, { part, role: m.role });
      if (part.type === "tool-approval-response" && isProviders(id)) sent.add(id);
    }
  }

  const given = new Map<string, Part>();
  const givenBy = givenOwners(messages, stored, storedOwners);
  for (const [i, m] of messages.entries()) {
    for (const [j, part] of partsOf(m).entries()) {
      const id = givenBy[i]![j];
      if (id === undefined) continue;
      const key = `${part.type}:${id}`;
      const original = kept.get(key);
      const role = original?.role ?? ROLE[part.type]!;
      if (m.role !== role) throw bad(`Continuation context has a ${part.type} in a ${m.role} message (expected ${role})`);
      if (!requests.has(id)) continue; // of the handler's own messages, not of the thread's
      if (!original) throw bad(`Continuation context cannot add ${NOUN[part.type]![0]}`);
      if (signed(original.part) !== signed(part)) throw bad(`Continuation context must preserve the stored ${part.type} for ${nameOf(part)}`);
      if (!given.has(key)) given.set(key, part);
    }
  }
  for (const id of requests) {
    const keys = unit(id).filter((k) => kept.has(k));
    const missing = keys.find((k) => !given.has(k));
    if (missing === undefined || (!approvalIds.has(id) && !keys.some((k) => given.has(k)))) continue;
    const { part } = kept.get(missing)!;
    throw bad(`Continuation context removed ${NOUN[part.type]![1]} for ${nameOf(part)}`);
  }

  const runs = new Set<string>();
  const waits = new Set<string>();
  // A step that used one id for two calls has one answer for both.
  const answered = new Set(stored.flatMap((m) => {
    const asks = partsOf(m).filter((p) => p.type === "tool-approval-request");
    const done = new Set(asks.flatMap((p) => (kept.has(`tool-result:${p.approvalId}`) ? [p.toolCallId] : [])));
    return asks.flatMap((p) => (done.has(p.toolCallId) ? [p.approvalId!] : []));
  }));
  for (const id of requests) {
    if (answered.has(id) || used.has(id)) continue;
    (approvalIds.has(id) && kept.has(`tool-approval-response:${id}`) ? runs : waits).add(id);
  }
  // Saved by the app: a step asks for its own calls.
  for (const id of runs) if (!kept.has(`tool-call:${id}`)) throw bad(`Stored approval ${id} has no tool call of its own: ${asked.get(id)!.toolCallId} is not in the thread, or another request is for it`);
  // A result goes right after its call, whatever the handler put between them: some providers refuse it anywhere else.
  const results = new Map<string, ModelMessage>();
  for (const [i, m] of messages.entries()) {
    if (m.role !== "tool") continue;
    for (const [j, part] of partsOf(m).entries()) {
      const id = givenBy[i]![j];
      if (part.type === "tool-result" && id !== undefined && approvalIds.has(id) && !results.has(id)) results.set(id, { ...m, content: [part] } as ModelMessage);
    }
  }
  // The options of the last message each of the two takes from: a handler's cache mark is mostly for the last one.
  const options: Record<string, ModelMessage["providerOptions"]> = {};
  const out: ModelMessage[] = [];
  for (const [i, m] of messages.entries()) {
    if (!Array.isArray(m.content)) {
      out.push(m);
      continue;
    }
    const left = partsOf(m).flatMap((part, j): Array<{ part: Part; id?: string }> => {
      const id = givenBy[i]![j];
      if (id === undefined || !requests.has(id)) return [{ part }];
      if (part.type === "tool-result") return results.has(id) ? [] : [{ part, id }];
      if (waits.has(id)) return [];
      if (runs.has(id)) {
        options[m.role] = m.providerOptions;
        return [];
      }
      return part.type === "tool-call" || isProviders(id) ? [{ part, id }] : [];
    });
    if (!left.length) continue;
    out.push({ ...m, content: left.map((x) => x.part) } as unknown as ModelMessage);
    const after = left.flatMap(({ part, id }) => (part.type === "tool-call" && id !== undefined && results.has(id) ? [results.get(id)!] : []));
    if (after.length) out.push({ ...after[0], content: after.flatMap(partsOf) } as unknown as ModelMessage);
  }
  const running = [...approvalIds].filter((id) => runs.has(id));
  if (running.length) {
    const last = (role: string, types: string[]) => ({ role, content: running.flatMap((id) => types.map((t) => given.get(`${t}:${id}`)!)), ...(options[role] ? { providerOptions: options[role] } : {}) }) as unknown as ModelMessage;
    out.push(last("assistant", ["tool-call", "tool-approval-request"]), last("tool", ["tool-approval-response"]));
  }
  return out;
}

/** The approvals that `stored` says yes to, each with the call that its request is for there (`signed`). */
function approvedIn(stored: readonly ModelMessage[]): Map<string, Set<string>> {
  const yes = new Map(stored.flatMap(partsOf).flatMap((p) => (p.type === "tool-approval-response" && p.approved ? [[p.approvalId!, new Set<string>()]] : [])));
  const of = owners(stored);
  for (const [i, m] of stored.entries()) for (const [j, p] of partsOf(m).entries()) if (p.type === "tool-call") yes.get(of[i]![j]!)?.add(signed(p));
  return yes;
}

const AUTO_DENIED = "auto-denied: new generation started";
/**
 * `messages` with an answer for every approval that the AI SDK will not act on: it does so for the decisions of the last
 * message only, and refuses a call of ours without a result that anything follows. So a call of ours gets a denied
 * result, and a provider's a denial. Only for the model: what is saved still waits. `counts`: the only decisions the AI
 * SDK may act on, of a call of ours the ones that are `claimed`, and of a provider's the ones the thread has (`stored`),
 * for the request and the call that it has. None counts for an id that is both a provider's call and one of ours: which
 * of the two is meant would be the AI SDK's to say.
 */
export function denyUnresolved(given: ModelMessage[], counts?: { stored: readonly ModelMessage[]; claimed: ReadonlySet<string> }): ModelMessage[] {
  /** The last call of each id so far: in the end, the ones the AI SDK takes. */
  const calls = new Map<string, Part>();
  const requests: Array<{ p: Part; at: number; call: Part | undefined }> = [];
  const results = new Map<string, number>();
  /** Where the last call of ours with each id is. */
  const ours = new Map<string, number>();
  const providers = new Set<string>();
  for (const [at, m] of given.entries()) {
    for (const p of partsOf(m)) {
      if (p.type === "tool-call") {
        calls.set(p.toolCallId!, p);
        if (p.providerExecuted) providers.add(p.toolCallId!);
        else ours.set(p.toolCallId!, at);
      } else if (p.type === "tool-approval-request") requests.push({ p, at, call: calls.get(p.toolCallId!) });
      else if (p.type === "tool-result") results.set(p.toolCallId!, at);
    }
  }
  // A request may come before its call in what a caller gives.
  for (const r of requests) r.call ??= calls.get(r.p.toolCallId!);
  const isBoth = (toolCallId: string) => providers.has(toolCallId) && ours.has(toolCallId);
  const approved = approvedIn(counts?.stored ?? []);
  const acts = given.at(-1);
  const isNone = (p: Part, m: ModelMessage) => {
    if (!counts || p.type !== "tool-approval-response") return false;
    const asked = requests.filter((r) => r.p.approvalId === p.approvalId);
    // What it was asked for, and, where the AI SDK acts on it, the call that it takes for that.
    const about = asked.flatMap((r) => [r.call, m === acts ? calls.get(r.p.toolCallId!) : undefined]).filter((call) => call !== undefined);
    if (!about.length) return false;
    if (asked.some((r) => isBoth(r.p.toolCallId!))) return true;
    if (!about.some((call) => call.providerExecuted)) return m === acts && !counts.claimed.has(p.approvalId!);
    return !!p.approved && !about.every((call) => approved.get(p.approvalId!)?.has(signed(call)));
  };
  const messages = given.flatMap((m, at) => {
    const parts = partsOf(m);
    const left = parts.filter((p) => !isNone(p, m));
    return [{ m: left.length === parts.length ? m : ({ ...m, content: left } as ModelMessage), at, empty: left.length === 0 && parts.length > 0 }];
  });
  // A no that does not count is still a no.
  const decisions = new Map<string, Part>();
  for (const m of given) for (const p of partsOf(m)) if (p.type === "tool-approval-response" && !decisions.has(p.approvalId!) && !(p.approved && isNone(p, m))) decisions.set(p.approvalId!, p);
  const last = messages.at(-1)?.m;
  const acted = new Set(last?.role === "tool" ? partsOf(last).flatMap((p) => (p.type === "tool-approval-response" ? [p.approvalId] : [])) : []);
  const denials = new Map<number, Part[]>();
  const denied = new Set<Part>();
  for (const { p, at, call } of requests) {
    const { approvalId, toolCallId } = p as { approvalId: string; toolCallId: string };
    const decision = decisions.get(approvalId);
    const both = counts && isBoth(toolCallId);
    // One of ours among them is answered as ours: after the last of them, or the AI SDK would miss its result.
    if (!call || (both ? results.get(toolCallId)! > ours.get(toolCallId)! : results.has(toolCallId)) || acted.has(approvalId) || (call.providerExecuted && decision && !both)) continue;
    // Two requests for one call, one of them a client's own.
    const once = both ? calls.get(toolCallId)! : call;
    if ((both || !call.providerExecuted) && (denied.has(once) || requests.some((r) => r.call === call && acted.has(r.p.approvalId)))) continue;
    denied.add(once);
    const no = decision?.approved === false;
    if (!no) console.warn(`agent: Auto-denying unresolved tool approval ${approvalId} (toolCallId: ${toolCallId}): new generation started`);
    const reason = no ? decision.reason : AUTO_DENIED;
    const because = reason !== undefined ? { reason } : {};
    const denial = call.providerExecuted && !both ? { type: "tool-approval-response", approvalId, approved: false, ...because, providerExecuted: true } : { type: "tool-result", toolCallId, toolName: call.toolName, output: { type: "execution-denied", ...because } };
    const after = both ? ours.get(toolCallId)! : at;
    denials.set(after, [...(denials.get(after) ?? []), denial]);
  }
  return messages.flatMap(({ m, at, empty }): ModelMessage[] => {
    const more = denials.get(at);
    return [...(empty ? [] : [m]), ...(more ? [{ role: "tool", content: more } as unknown as ModelMessage] : [])];
  });
}

/**
 * What a caller gives a generation, without its requests and decisions, as it is saved: once in the thread they would
 * count as the thread's own. An approval begins with the step of a generation, or with a message the app saves.
 */
export function withoutApprovals<M extends Holds>(messages: readonly M[]): M[] {
  return messages.flatMap((m) => {
    const parts = partsOf(m);
    const left = parts.filter((p) => !p.type.startsWith("tool-approval-"));
    return left.length === parts.length ? [m] : left.length ? [{ ...m, content: left }] : [];
  });
}

/** Throws when a call of ours has no result where the AI SDK wants it: it would, once the approved calls had run. */
export function assertAnswered(messages: readonly ModelMessage[]): void {
  const requests = new Map<string, string>();
  const open = new Set<string>();
  const check = () => {
    const [id] = open;
    if (id !== undefined) throw bad(`Continuation context has a tool call with no result: ${id}`);
  };
  for (const m of messages) {
    if (m.role === "user" || m.role === "system") check();
    for (const p of partsOf(m)) {
      if (p.type === "tool-call" && !p.providerExecuted) open.add(p.toolCallId!);
      else if (p.type === "tool-approval-request") requests.set(p.approvalId!, p.toolCallId!);
      else if (p.type === "tool-result" && m.role === "tool") open.delete(p.toolCallId!);
    }
  }
  const last = messages.at(-1);
  if (last?.role === "tool") for (const p of partsOf(last)) if (p.type === "tool-approval-response") open.delete(requests.get(p.approvalId!) ?? "");
  check();
}
