// Action and indexing queues for `ember deploy` / `ember destroy` (issue #219, PLAN §8, contracts.md "Deploy
// resources"). ember.json `queues.partitions` = P (1–32, default 1):
//
//   partition 0      `ember-<project>-<env>-actions` (EMBER_ACTIONS)    `-indexing` (EMBER_INDEXING, deploy/ai.ts)
//   partition i ≥ 1  `ember-<project>-<env>-act-<i>` (EMBER_ACTIONS_<i>) `-idx-<i>` (EMBER_INDEXING_<i>)
//
// The suffixes are short so `RESOURCE_SUFFIX_MAX` ("-indexing") still bounds every name (preview names unchanged).
// Actions queues exist with `resources.actions`, indexing partitions when the schema has external indexes (the
// indexing queue itself stays deploy/ai.ts's). With P > 1 the Worker also gets the var EMBER_QUEUE_PARTITIONS.
//
// The deploy, all idempotent (a second run with the same config writes nothing here):
//   - before the upload: lists the account's queues once; refuses when the missing ones would pass the account's
//     queue limit; creates the missing ones (adopting a queue that exists, e.g. an `-actions` made by hand);
//   - after the upload: makes this Worker the consumer of each (explicit settings, `max_concurrency` included),
//     adopting a consumer it already is;
//   - after the deploy: a partition queue of this env that the config no longer wants ("removed": a shrink, or its
//     kind gone) keeps its queue and consumer so in-flight messages settle. It is deleted only once (a) no live
//     version of the Worker binds it (the version live before this deploy did not: so the deploy that shrinks never
//     deletes, a later one does), (b) the deploy is not gradual, and (c) the Queues API reports it empty
//     (`GET /queues/{id}/metrics`). State lives in the API (queue names, the Worker's bindings), not in a local file.
//     A job whose message is lost anyway is not lost: an action's lease brings it back to the shard, and the
//     indexing outbox re-sends.

import type { CfClient } from "./cf.ts";
import { CloudflareApiError } from "./cf.ts";
import { isConflict } from "./files.ts";

export type PartitionKind = "actions" | "indexing";

export interface PartitionQueue {
  name: string;
  kind: PartitionKind;
  /** 0 = `-actions` (indexing partition 0 is deploy/ai.ts's `-indexing`, never listed here). */
  index: number;
}

/** What the environment needs: P, and which kinds are partitioned. */
export interface PartitionSpec {
  partitions: number;
  actions: boolean;
  indexing: boolean;
}

/** Cloudflare Queues per account (https://developers.cloudflare.com/queues/platform/limits/); the API reports usage, not the limit. */
export const QUEUES_PER_ACCOUNT = 10_000;
/** Concurrent consumer invocations per queue: Cloudflare's maximum, set explicitly. */
export const QUEUE_MAX_CONCURRENCY = 250;
/** The actions queues' consumer. Retries are cheap: the shard owns a job's retries and its lease brings it back. */
export const ACTIONS_CONSUMER = { batch_size: 10, max_retries: 3, max_wait_time_ms: 1000, max_concurrency: QUEUE_MAX_CONCURRENCY };
/** The indexing partitions' consumer: the indexing queue's settings (deploy/ai.ts `wireIndexingQueue`). */
export const INDEXING_CONSUMER = { batch_size: 10, max_retries: 10, max_wait_time_ms: 500, max_concurrency: QUEUE_MAX_CONCURRENCY };

const SUFFIX: Record<PartitionKind, string> = { actions: "act", indexing: "idx" };

export function partitionQueueName(project: string, env: string, kind: PartitionKind, index: number): string {
  if (index === 0) return `ember-${project}-${env}-${kind}`;
  return `ember-${project}-${env}-${SUFFIX[kind]}-${index}`;
}

export function partitionBinding(kind: PartitionKind, index: number): string {
  const base = kind === "actions" ? "EMBER_ACTIONS" : "EMBER_INDEXING";
  return index === 0 ? base : `${base}_${index}`;
}

/** The plain var the Worker reads P from (absent = 1), set by `ember deploy` only when P > 1. */
export const QUEUE_PARTITIONS_VAR = "EMBER_QUEUE_PARTITIONS";

/** Binding names partitions reserve (components may not ask for them). */
export const PARTITION_BINDING_RE = /^EMBER_(ACTIONS|INDEXING)_\d+$/;

/**
 * A partition queue (i ≥ 1) of this environment, from its name; null for any other queue. No other environment or
 * project yields such a name: another environment's own queues end in a suffix of their own (`-files`, `-act-<i>`,
 * ...), and a component queue's name part starts with a letter.
 */
export function parsePartitionQueue(project: string, env: string, name: string): PartitionQueue | null {
  const head = `ember-${project}-${env}-`;
  if (!name.startsWith(head)) return null;
  const m = /^(act|idx)-([1-9]\d?)$/.exec(name.slice(head.length));
  if (!m) return null;
  return { name, kind: m[1] === "act" ? "actions" : "indexing", index: Number(m[2]) };
}

/** The queues the spec needs: `-actions` and `-act-<i>` with actions, `-idx-<i>` with indexing (i < P). */
export function desiredPartitionQueues(project: string, env: string, s: PartitionSpec): PartitionQueue[] {
  const out: PartitionQueue[] = [];
  for (const kind of ["actions", "indexing"] as const) {
    if (!s[kind]) continue;
    for (let i = kind === "actions" ? 0 : 1; i < s.partitions; i++) out.push({ name: partitionQueueName(project, env, kind, i), kind, index: i });
  }
  return out;
}

/** Producer bindings of partitions i ≥ 1 (partition 0's are plan.ts's / ai.ts's) and the var, when P > 1. */
export function partitionBindings(s: PartitionSpec, project: string, env: string): Array<{ type: "queue"; name: string; queue_name: string } | { type: "plain_text"; name: string; text: string }> {
  if (s.partitions <= 1) return [];
  const out: ReturnType<typeof partitionBindings> = [];
  for (const q of desiredPartitionQueues(project, env, s)) if (q.index > 0) out.push({ type: "queue", name: partitionBinding(q.kind, q.index), queue_name: q.name });
  out.push({ type: "plain_text", name: QUEUE_PARTITIONS_VAR, text: String(s.partitions) });
  return out;
}

type QueueRow = { queue_id: string; queue_name: string };

/**
 * Every queue of the account (paged) and the account's usage: `result_info.total_count` when the API sends it,
 * else the number listed.
 */
export async function listQueues(client: CfClient): Promise<{ queues: QueueRow[]; total: number }> {
  const queues: QueueRow[] = [];
  let total = 0;
  for (let page = 1; page <= 200; page++) {
    const r = await client.request<QueueRow[]>("GET", `/queues?page=${page}&per_page=100`);
    if (!r.success) throw new CloudflareApiError(`GET /queues?page=${page}&per_page=100`, r.status, r.errors);
    const rows = r.result ?? [];
    queues.push(...rows);
    total = Math.max(total, r.resultInfo?.total_count ?? 0);
    const pages = r.resultInfo?.total_pages;
    if (rows.length < 100 || (pages !== undefined && page >= pages)) break;
  }
  return { queues, total: Math.max(total, queues.length) };
}

/** The deploy would create more queues than the account may hold. */
export class QueueLimitError extends Error {
  override readonly name = "QueueLimitError";
  readonly usage: number;
  readonly adding: string[];
  readonly limit: number;
  constructor(usage: number, adding: string[], limit: number) {
    super(
      `queues.partitions: this deploy needs ${adding.length} new queue${adding.length === 1 ? "" : "s"} (${adding.join(", ")}), ` +
        `but the account already has ${usage} of ${limit} queues (Cloudflare's limit per account). Nothing was created. ` +
        `Lower "queues.partitions" in ember.json or delete unused queues, then deploy again.`,
    );
    this.usage = usage;
    this.adding = adding;
    this.limit = limit;
  }
}

export interface PartitionState {
  /** Queue ids by name: the desired queues and the removed ones still there. */
  ids: Map<string, string>;
  desired: PartitionQueue[];
  /** This env's partition queues the config no longer wants. */
  removed: PartitionQueue[];
  /** Removed queues a version of the Worker live before this deploy binds (or all of them when unreadable). */
  stillBound: Set<string>;
  created: string[];
}

type Consumer = { consumer_id?: string; script?: string; script_name?: string; service?: string };
const consumerScript = (k: Consumer) => k.script ?? k.script_name ?? k.service;

/**
 * Before the upload. `liveBindings`: the queue names the live Worker binds (read only when there are removed
 * partitions); null = no Worker. `limit`: queues per account (tests).
 */
export async function ensurePartitionQueues(
  client: CfClient,
  project: string,
  env: string,
  spec: PartitionSpec,
  liveBindings: () => Promise<Set<string> | null>,
  log: (l: string) => void,
  limit = QUEUES_PER_ACCOUNT,
): Promise<PartitionState> {
  const { queues, total } = await listQueues(client);
  const byName = new Map(queues.map((q) => [q.queue_name, q.queue_id]));
  const desired = desiredPartitionQueues(project, env, spec);
  const wanted = new Set(desired.map((q) => q.name));
  const missing = desired.filter((q) => !byName.has(q.name));
  if (missing.length && total + missing.length > limit) throw new QueueLimitError(total, missing.map((q) => q.name), limit);
  const created: string[] = [];
  for (const q of missing) {
    let id: string | undefined;
    try {
      id = (await client.call<{ queue_id: string }>("POST", "/queues", { queue_name: q.name })).queue_id;
      created.push(q.name);
    } catch (e) {
      // Only "already exists" (created concurrently) falls back to a lookup.
      if (!isConflict(e)) throw e;
      id = (await listQueues(client)).queues.find((x) => x.queue_name === q.name)?.queue_id;
    }
    if (!id) throw new Error(`queue ${q.name}: could not be created or found`);
    byName.set(q.name, id);
  }
  const removed = queues
    .map((q) => parsePartitionQueue(project, env, q.queue_name))
    .filter((q): q is PartitionQueue => !!q && !wanted.has(q.name))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.index - b.index);
  let stillBound = new Set<string>();
  if (removed.length) {
    try {
      stillBound = (await liveBindings()) ?? new Set();
    } catch {
      // Unknown: keep every removed partition this time (a later deploy deletes it).
      stillBound = new Set(removed.map((q) => q.name));
    }
  }
  const ids = new Map<string, string>();
  for (const q of [...desired, ...removed]) ids.set(q.name, byName.get(q.name)!);
  const parts = [`${desired.length} queue${desired.length === 1 ? "" : "s"}${created.length ? ` (created ${created.join(", ")})` : " (ok)"}`];
  if (removed.length) parts.push(`${removed.length} removed partition${removed.length === 1 ? "" : "s"} still consumed (${removed.map((q) => q.name).join(", ")})`);
  log(`  queues (partitions ${spec.partitions}): ${parts.join("; ")}`);
  return { ids, desired, removed, stillBound, created };
}

/**
 * After the upload: this Worker consumes every desired queue and every removed one still there (so in-flight
 * messages settle). A queue this Worker already consumes is adopted as is; one another script consumes is left
 * alone with a warning (a queue has one consumer). Returns the queues it attached to.
 */
export async function wirePartitionQueues(client: CfClient, worker: string, state: PartitionState, log: (l: string) => void): Promise<string[]> {
  const added: string[] = [];
  for (const q of [...state.desired, ...state.removed]) {
    const id = state.ids.get(q.name);
    if (!id) continue;
    const consumers = (await client.call<Consumer[]>("GET", `/queues/${id}/consumers`)) ?? [];
    if (consumers.some((k) => consumerScript(k) === worker)) continue;
    const other = consumers.find((k) => consumerScript(k));
    if (other) {
      log(`  warning: queue ${q.name} is consumed by ${consumerScript(other)}, not ${worker}; left as is (its messages do not reach this Worker)`);
      continue;
    }
    await client.call("POST", `/queues/${id}/consumers`, { type: "worker", script_name: worker, settings: q.kind === "actions" ? ACTIONS_CONSUMER : INDEXING_CONSUMER });
    added.push(q.name);
  }
  if (added.length) log(`  queues: Worker consumer added (${added.join(", ")})`);
  return added;
}

export interface PruneResult {
  deleted: string[];
  kept: Array<{ queue: string; reason: string }>;
}

/**
 * After the deploy: deletes each removed partition no live version binds and the Queues API reports empty, after
 * detaching this Worker. `gradual`: this deploy split traffic, or the deployment it replaced was split (an older
 * version may still produce): nothing is deleted.
 */
export async function prunePartitionQueues(client: CfClient, worker: string, state: PartitionState, gradual: boolean, log: (l: string) => void): Promise<PruneResult> {
  const out: PruneResult = { deleted: [], kept: [] };
  for (const q of state.removed) {
    const id = state.ids.get(q.name);
    if (!id) continue;
    if (gradual) {
      out.kept.push({ queue: q.name, reason: "gradual deployment: an older version may still send to it" });
      continue;
    }
    if (state.stillBound.has(q.name)) {
      out.kept.push({ queue: q.name, reason: "the previous version still sent to it; a later deploy deletes it once empty" });
      continue;
    }
    const m = await client.request<{ backlog_count?: number; backlog_bytes?: number; oldest_message_timestamp_ms?: number }>("GET", `/queues/${id}/metrics`);
    const backlog = m.success ? m.result?.backlog_count : undefined;
    if (!m.success || backlog !== 0 || (m.result?.backlog_bytes ?? 0) !== 0 || !!m.result?.oldest_message_timestamp_ms) {
      out.kept.push({ queue: q.name, reason: m.success ? `not empty (${backlog ?? "unknown"} message${backlog === 1 ? "" : "s"}): still draining` : `its backlog could not be read (${m.status})` });
      continue;
    }
    const consumers = (await client.call<Consumer[]>("GET", `/queues/${id}/consumers`)) ?? [];
    const foreign = consumers.find((k) => consumerScript(k) && consumerScript(k) !== worker);
    if (foreign) {
      out.kept.push({ queue: q.name, reason: `consumed by ${consumerScript(foreign)}, not ${worker}` });
      continue;
    }
    for (const k of consumers) if (k.consumer_id) await client.call("DELETE", `/queues/${id}/consumers/${k.consumer_id}`);
    await client.call("DELETE", `/queues/${id}`);
    out.deleted.push(q.name);
  }
  for (const k of out.kept) log(`  queue ${k.queue} kept: ${k.reason}`);
  if (out.deleted.length) log(`  queues: deleted empty removed partition${out.deleted.length === 1 ? "" : "s"} ${out.deleted.join(", ")}`);
  return out;
}

/** `ember destroy`: this env's `-actions` and every partition queue (i ≥ 1), by name. */
export async function envPartitionQueues(client: CfClient, project: string, env: string): Promise<QueueRow[]> {
  const actions = partitionQueueName(project, env, "actions", 0);
  return (await listQueues(client)).queues.filter((q) => q.queue_name === actions || parsePartitionQueue(project, env, q.queue_name));
}

/** Detaches `worker` from the queue (before the Worker is deleted: Cloudflare refuses while it consumes one). */
export async function detachConsumer(client: CfClient, queueId: string, worker: string): Promise<boolean> {
  const consumers = (await client.call<Consumer[]>("GET", `/queues/${queueId}/consumers`)) ?? [];
  let removed = false;
  for (const k of consumers) {
    if (consumerScript(k) === worker && k.consumer_id) {
      await client.call("DELETE", `/queues/${queueId}/consumers/${k.consumer_id}`);
      removed = true;
    }
  }
  return removed;
}
