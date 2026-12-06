// Action and indexing queues for `ember deploy` / `ember destroy` (issue #219, PLAN §8, contracts.md "Job queues").
// ember.json `queues.partitions` = P (1–32, default 1):
//
//   partition 0      `ember-<project>-<env>-actions` (EMBER_ACTIONS)    `-indexing` (EMBER_INDEXING, deploy/ai.ts)
//   partition i ≥ 1  `ember-<project>-<env>-act-<i>` (EMBER_ACTIONS_<i>) `-idx-<i>` (EMBER_INDEXING_<i>)
//
// The suffixes are short so `RESOURCE_SUFFIX_MAX` ("-indexing") still bounds every name (preview names unchanged).
// Actions queues exist with `resources.actions`, indexing partitions when the schema has external indexes (the
// indexing queue itself stays deploy/ai.ts's). With P > 1 the Worker also gets the var EMBER_QUEUE_PARTITIONS. The
// runtime routes to the partitions with slice #219b; until then they sit idle (consumed, harmless).
//
// The deploy, all idempotent (a second run with the same config writes nothing here):
//   - before the metadata is built (`scanPartitionQueues`, reads only): lists the account's queues once, reads the
//     consumers of the ones that exist, refuses when the missing ones would pass the account's queue limit or when a
//     partition queue (a name this CLI owns) is consumed by another script;
//   - before the upload (`createPartitionQueues`): creates the missing ones (adopting a queue that exists, e.g. an
//     `-actions` made by hand);
//   - after the upload (`wirePartitionQueues`): makes this Worker the consumer of each (explicit settings), adopting a
//     consumer it already is;
//   - after the deploy (`prunePartitionQueues`): a partition queue of this env that the config no longer wants
//     ("removed": a shrink, or its kind gone) keeps its queue and consumer so in-flight messages settle. It is deleted
//     only once (a) no version the active deployment serves binds it (each read with `GET .../versions/{id}`), (b) the
//     deploy is not gradual and did not replace a split deployment, (c) that deployment is at least
//     `PARTITION_DELETE_GRACE_MS` old, (d) the Queues API reports it empty and (e) no other consumer reads it.
//     State lives in the API (queue names, the live versions' bindings), not in a local file. While removed
//     partitions exist the uploaded version carries the var EMBER_QUEUE_DRAINING (their suffixes), so the next deploy
//     looks for them even when the environment no longer manages queues (`resources.actions` off, P = 1, no index).

import type { CfClient } from "./cf.ts";
import { CloudflareApiError } from "./cf.ts";
import { QUEUE_PARTITIONS_MAX } from "../config.ts";
import { findQueue } from "./ai.ts";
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

/**
 * Cloudflare's default queues per account. On Workers Paid the limit is "Unlimited, with a default limit of 10,000
 * per account" (https://developers.cloudflare.com/queues/platform/limits/): it can be raised, and the API reports
 * usage, not the limit.
 */
export const QUEUES_PER_ACCOUNT = 10_000;
/**
 * `max_concurrency: null`: "Set to `null` to automatically opt in to the platform's maximum (recommended)"
 * (https://developers.cloudflare.com/api/resources/queues/subresources/consumers/methods/create/). Explicit, so the
 * consumer is never pinned below the platform's maximum (250 today) and follows it if it grows.
 */
export const QUEUE_MAX_CONCURRENCY = null;
/** The actions queues' consumer. Retries are cheap: the shard owns a job's retries and its lease brings it back. */
export const ACTIONS_CONSUMER = { batch_size: 10, max_retries: 3, max_wait_time_ms: 1000, max_concurrency: QUEUE_MAX_CONCURRENCY };
/**
 * The indexing partitions' consumer: the indexing queue's batch and retry settings (deploy/ai.ts `wireIndexingQueue`,
 * which leaves `max_concurrency` unset, i.e. the platform's autoscaling), with `max_concurrency: null` explicit.
 */
export const INDEXING_CONSUMER = { batch_size: 10, max_retries: 10, max_wait_time_ms: 500, max_concurrency: QUEUE_MAX_CONCURRENCY };

/**
 * A removed partition is deleted only once the deployment that serves traffic is at least this old (and nothing else
 * keeps it). A Durable Object that started before that deployment may keep running the older code, which sends to
 * the removed partition, until it restarts (Cloudflare documents no bound for the default update; ember deploy never
 * sets `code_update_strategy: "deferred"`), and an action job dispatched just before it holds a lease of
 * `scheduler.actionLeaseMs` (5 minutes by default). One hour covers both with a wide margin. (Queue metrics are
 * best-effort, so "empty" alone is not enough right after a shrink; and a send to a deleted queue costs the job an
 * attempt today, contracts.md "Job queues".)
 */
export const PARTITION_DELETE_GRACE_MS = 60 * 60_000;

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
/**
 * The plain var `ember deploy` sets while removed partitions of the env still exist (their suffixes, `act-2,idx-1`):
 * the next deploy reads it from the live version and looks for them even when it manages no queue any more. The
 * runtime ignores it.
 */
export const QUEUE_DRAINING_VAR = "EMBER_QUEUE_DRAINING";

/** Binding names partitions reserve (`ember.json` vars and components may not take them). */
export const PARTITION_BINDING_RE = /^EMBER_(ACTIONS|INDEXING)_\d+$/;

/** A name the deploy's queue partitions own: refused in `ember.json` vars and as a component (queue) binding. */
export function isPartitionReserved(name: string): boolean {
  return name === QUEUE_PARTITIONS_VAR || name === QUEUE_DRAINING_VAR || PARTITION_BINDING_RE.test(name);
}

/**
 * A partition queue (1 ≤ i < QUEUE_PARTITIONS_MAX) of this environment, from its name; null for any other queue. No
 * other environment or project yields such a name: another environment's own queues end in a suffix of their own
 * (`-files`, `-act-<i>`, ...), and a component queue's name part starts with a letter. An index the CLI never
 * creates (`-act-40`) is not ours.
 */
export function parsePartitionQueue(project: string, env: string, name: string): PartitionQueue | null {
  const head = `ember-${project}-${env}-`;
  if (!name.startsWith(head)) return null;
  const m = /^(act|idx)-([1-9]\d?)$/.exec(name.slice(head.length));
  if (!m || Number(m[2]) >= QUEUE_PARTITIONS_MAX) return null;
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

/** EMBER_QUEUE_DRAINING's value: the removed partitions' suffixes (`act-2,idx-1`). */
export function drainingValue(project: string, env: string, removed: PartitionQueue[]): string {
  const head = `ember-${project}-${env}-`.length;
  return removed.map((q) => q.name.slice(head)).join(",");
}

/** What the live versions bind: queue names and binding names. */
export interface LiveBindings {
  queues: Set<string>;
  names: Set<string>;
}

/**
 * The bindings of every version the active deployment serves: `GET /workers/scripts/{worker}/versions/{id}`, whose
 * result carries `resources.bindings`
 * (https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/get/).
 * Not `GET .../settings`, which shows the latest uploaded version, not the ones serving traffic (an upload whose
 * deployment failed, or a rollback). Throws when any of them cannot be read: the caller then keeps every removed
 * partition.
 */
export async function activeVersionBindings(client: CfClient, worker: string, versionIds: string[]): Promise<LiveBindings> {
  const out: LiveBindings = { queues: new Set(), names: new Set() };
  for (const id of versionIds) {
    const v = await client.call<{ resources?: { bindings?: unknown } }>("GET", `/workers/scripts/${worker}/versions/${id}`);
    const bindings = v?.resources?.bindings;
    if (!Array.isArray(bindings)) throw new Error(`version ${id} of ${worker}: no bindings in the answer`);
    for (const b of bindings as Array<{ type?: string; name?: string; queue_name?: string }>) {
      if (typeof b.name === "string") out.names.add(b.name);
      if (b.type === "queue" && typeof b.queue_name === "string") out.queues.add(b.queue_name);
    }
  }
  return out;
}

/** The live versions bind queue partitions (or removed ones still drain): the deploy manages the env's queues. */
export function bindsPartitions(b: LiveBindings): boolean {
  return [...b.names].some((n) => n === QUEUE_PARTITIONS_VAR || n === QUEUE_DRAINING_VAR || PARTITION_BINDING_RE.test(n));
}

type QueueRow = { queue_id: string; queue_name: string };

/** `GET /queues` page size: "min 1, max 500" (https://developers.cloudflare.com/api/resources/queues/methods/list/). */
export const QUEUES_PER_PAGE = 500;

/**
 * Every queue of the account (paged) and the account's usage: `result_info.total_count` ("Total queues available
 * without any search parameters") when the API sends it, else the number listed. `result_info.total_pages` bounds the
 * pages when present; without it, pages are read until an empty one (or one that repeats the first).
 */
export async function listQueues(client: CfClient): Promise<{ queues: QueueRow[]; total: number }> {
  const queues: QueueRow[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let page = 1; ; page++) {
    const path = `/queues?page=${page}&per_page=${QUEUES_PER_PAGE}`;
    const r = await client.request<QueueRow[]>("GET", path);
    if (!r.success) throw new CloudflareApiError(`GET ${path}`, r.status, r.errors);
    const rows = r.result ?? [];
    total = Math.max(total, r.resultInfo?.total_count ?? 0);
    // An API that ignored `page` would serve the same rows forever.
    if (!rows.length || seen.has(rows[0]!.queue_id)) break;
    for (const q of rows) {
      if (seen.has(q.queue_id)) continue;
      seen.add(q.queue_id);
      queues.push(q);
    }
    const pages = r.resultInfo?.total_pages;
    if (pages !== undefined && page >= pages) break;
  }
  return { queues, total: Math.max(total, queues.length) };
}

/**
 * The deploy would create more queues than the account may hold (Cloudflare's default limit, not raised). Only a
 * deploy that adds partitions can get here: a lone missing `-actions` passes the limit only when the usage is already
 * at or above it, which means the limit was raised (a warning, not this error).
 */
export class QueueLimitError extends Error {
  override readonly name = "QueueLimitError";
  readonly usage: number;
  readonly adding: string[];
  readonly limit: number;
  constructor(usage: number, adding: PartitionQueue[], limit: number) {
    super(
      `queues.partitions: this deploy needs ${adding.length} new queue${adding.length === 1 ? "" : "s"} (${adding.map((q) => q.name).join(", ")}), ` +
        `but the account already has ${usage} of ${limit} queues (Cloudflare's default limit per account). No queue was created and the Worker was not uploaded. ` +
        `Lower "queues.partitions" in ember.json, delete unused queues, or ask Cloudflare to raise the limit, then deploy again.`,
    );
    this.usage = usage;
    this.adding = adding.map((q) => q.name);
    this.limit = limit;
  }
}

/** A partition queue (a name `ember deploy` owns) has a consumer other than this Worker. */
export class PartitionOwnershipError extends Error {
  override readonly name = "PartitionOwnershipError";
  constructor(queue: string, consumer: string, worker: string) {
    super(
      `queue ${queue} is consumed by ${consumer}, not ${worker}. ember deploy owns the partition queue names (-act-<i>, -idx-<i>) of its environments: ` +
        `detach that consumer (or delete the queue), then deploy again. No queue was created and the Worker was not uploaded.`,
    );
  }
}

type Consumer = { consumer_id?: string; script_name?: string; script?: string; service?: string; type?: string };
/** A consumer's Worker: `script_name` (https://developers.cloudflare.com/api/resources/queues/subresources/consumers/methods/list/); older answers said `script` / `service`. */
const consumerScript = (k: Consumer) => k.script_name ?? k.script ?? k.service;
/** How to name a consumer that is not this Worker: its script, else its type (an `http_pull` consumer has no script). */
const describeConsumer = (k: Consumer) => consumerScript(k) ?? `a${k.type === "http_pull" ? "n http_pull" : k.type ? ` ${k.type}` : "n unnamed"} consumer`;

export interface PartitionState {
  /** Queue ids by name: the desired queues that exist (or were created) and the removed ones still there. */
  ids: Map<string, string>;
  desired: PartitionQueue[];
  /** Desired queues that did not exist at the scan (created by `createPartitionQueues`). */
  missing: PartitionQueue[];
  /** This env's partition queues the config no longer wants. */
  removed: PartitionQueue[];
  /** The consumers of each queue that existed at the scan. */
  consumers: Map<string, Consumer[]>;
  /** Removed queues a version the active deployment serves binds (or all of them when unreadable). */
  stillBound: Set<string>;
  created: string[];
}

export interface ScanOptions {
  worker: string;
  /** The queue names the live versions bind (read only when a removed partition exists); null = no Worker. */
  liveQueues: () => Promise<Set<string> | null>;
  log: (l: string) => void;
  /** Queues per account (tests). */
  limit?: number;
}

/**
 * Reads only, before the metadata is built: the account's queues, which of this env's are missing or removed, the
 * consumers of the existing ones and the removed ones the live versions still bind. Refuses (before any queue is
 * created or the Worker uploaded) when the queues this step would create pass the account's default queue limit (a
 * usage already at or above it means the limit was raised: Cloudflare's create decides, with a warning), or when a
 * desired partition queue (i ≥ 1) has another consumer. Counts only the queues this step creates (`-actions`,
 * `-act-<i>`, `-idx-<i>`), not `-files`, `-indexing` or component queues.
 */
export async function scanPartitionQueues(client: CfClient, project: string, env: string, spec: PartitionSpec, o: ScanOptions): Promise<PartitionState> {
  const limit = o.limit ?? QUEUES_PER_ACCOUNT;
  const { queues, total } = await listQueues(client);
  const byName = new Map(queues.map((q) => [q.queue_name, q.queue_id]));
  const desired = desiredPartitionQueues(project, env, spec);
  const wanted = new Set(desired.map((q) => q.name));
  const missing = desired.filter((q) => !byName.has(q.name));
  if (missing.length && total + missing.length > limit) {
    if (total < limit) throw new QueueLimitError(total, missing, limit);
    o.log(`  warning: the account lists ${total} queues, at or above Cloudflare's default limit of ${limit}: its limit was evidently raised, so this deploy creates ${missing.length} more and Cloudflare's own answer decides`);
  }
  const removed = queues
    .map((q) => parsePartitionQueue(project, env, q.queue_name))
    .filter((q): q is PartitionQueue => !!q && !wanted.has(q.name))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.index - b.index);
  const ids = new Map<string, string>();
  const consumers = new Map<string, Consumer[]>();
  for (const q of [...desired, ...removed]) {
    const id = byName.get(q.name);
    if (!id) continue;
    ids.set(q.name, id);
    const list = (await client.call<Consumer[]>("GET", `/queues/${id}/consumers`)) ?? [];
    consumers.set(q.name, list);
    const foreign = list.find((k) => consumerScript(k) !== o.worker);
    if (foreign && q.index > 0 && wanted.has(q.name)) throw new PartitionOwnershipError(q.name, describeConsumer(foreign), o.worker);
  }
  let stillBound = new Set<string>();
  if (removed.length) {
    try {
      stillBound = (await o.liveQueues()) ?? new Set();
    } catch {
      // Unknown: keep every removed partition this time (a later deploy deletes it).
      stillBound = new Set(removed.map((q) => q.name));
    }
  }
  return { ids, desired, missing, removed, consumers, stillBound, created: [] };
}

/** Before the upload: creates the missing queues; one created meanwhile (a concurrent deploy) is adopted. */
export async function createPartitionQueues(client: CfClient, state: PartitionState, spec: PartitionSpec, log: (l: string) => void): Promise<string[]> {
  for (const q of state.missing) {
    let id: string | null = null;
    try {
      id = (await client.call<{ queue_id: string }>("POST", "/queues", { queue_name: q.name })).queue_id;
      state.created.push(q.name);
    } catch (e) {
      // Only "already exists" (created concurrently) falls back to a lookup: by name first, then the full list (the
      // list API documents no `name` filter, so `findQueue`'s may be ignored).
      if (!isConflict(e)) throw e;
      id = (await findQueue(client, q.name)) ?? (await listQueues(client)).queues.find((x) => x.queue_name === q.name)?.queue_id ?? null;
    }
    if (!id) throw new Error(`queue ${q.name}: could not be created or found`);
    state.ids.set(q.name, id);
  }
  const { desired, removed, created } = state;
  const parts = [`${desired.length} queue${desired.length === 1 ? "" : "s"}${created.length ? ` (created ${created.join(", ")})` : " (ok)"}`];
  if (removed.length) parts.push(`${removed.length} removed partition${removed.length === 1 ? "" : "s"} still consumed (${removed.map((q) => q.name).join(", ")})`);
  log(`  queues (partitions ${spec.partitions}): ${parts.join("; ")}`);
  return created;
}

/** Scan, then create (tests and callers that need no metadata in between). */
export async function ensurePartitionQueues(client: CfClient, project: string, env: string, spec: PartitionSpec, o: ScanOptions): Promise<PartitionState> {
  const state = await scanPartitionQueues(client, project, env, spec, o);
  await createPartitionQueues(client, state, spec, o.log);
  return state;
}

/**
 * After the upload: this Worker consumes every desired queue and every removed one still there (so in-flight
 * messages settle). A queue this Worker already consumes is adopted as is; one another consumer reads is left alone
 * with a warning (a queue has one consumer; a desired partition was refused at the scan). A queue that existed without
 * a consumer gets one, and its retained backlog is then delivered: logged from one `GET /queues/{id}/metrics`. A
 * consumer create that fails is re-checked: a concurrent deploy may have attached this Worker meanwhile. Returns the
 * queues it attached to.
 */
export async function wirePartitionQueues(client: CfClient, worker: string, state: PartitionState, log: (l: string) => void): Promise<string[]> {
  const added: string[] = [];
  for (const q of [...state.desired, ...state.removed]) {
    const id = state.ids.get(q.name);
    if (!id) continue;
    const consumers = state.consumers.get(q.name) ?? [];
    if (consumers.some((k) => consumerScript(k) === worker)) continue;
    const other = consumers[0];
    if (other) {
      log(`  warning: queue ${q.name} is consumed by ${describeConsumer(other)}, not ${worker}; left as is (its messages do not reach this Worker)`);
      continue;
    }
    if (!state.created.includes(q.name)) {
      const m = await client.request<{ backlog_count?: number }>("GET", `/queues/${id}/metrics`);
      const n = m.success ? m.result?.backlog_count : undefined;
      log(`  queues: ${q.name} existed without a consumer; ${worker} now consumes it${n === undefined ? " (its backlog could not be read)" : n ? ` and receives the ${n} message${n === 1 ? "" : "s"} it retained` : " (empty)"}`);
    }
    try {
      await client.call("POST", `/queues/${id}/consumers`, { type: "worker", script_name: worker, settings: q.kind === "actions" ? ACTIONS_CONSUMER : INDEXING_CONSUMER });
    } catch (e) {
      const now = (await client.call<Consumer[]>("GET", `/queues/${id}/consumers`).catch(() => null)) ?? [];
      if (now.some((k) => consumerScript(k) === worker)) {
        log(`  queues: ${worker} already consumes ${q.name} (attached concurrently)`);
        continue;
      }
      throw e;
    }
    added.push(q.name);
  }
  if (added.length) log(`  queues: Worker consumer added (${added.join(", ")})`);
  return added;
}

export interface PruneResult {
  deleted: string[];
  kept: Array<{ queue: string; reason: string }>;
}

export interface PruneOptions {
  /** This deploy split traffic, or the deployment it replaced was split (an older version may still produce). */
  gradual: boolean;
  /** When the deployment serving traffic before this deploy was created (ms; `created_on`); undefined = unknown. */
  deployedAt: number | undefined;
  /** Now (ms; tests). */
  now?: number;
}

/**
 * After the deploy: deletes each removed partition that no active version binds, once the deployment serving traffic
 * is `PARTITION_DELETE_GRACE_MS` old, the Queues API reports it empty and no other consumer reads it, after detaching
 * this Worker. Anything else keeps it, with the reason.
 */
export async function prunePartitionQueues(client: CfClient, worker: string, state: PartitionState, o: PruneOptions, log: (l: string) => void): Promise<PruneResult> {
  const out: PruneResult = { deleted: [], kept: [] };
  const now = o.now ?? Date.now();
  for (const q of state.removed) {
    const id = state.ids.get(q.name);
    if (!id) continue;
    if (o.gradual) {
      out.kept.push({ queue: q.name, reason: "gradual deployment: an older version may still send to it" });
      continue;
    }
    if (state.stillBound.has(q.name)) {
      out.kept.push({ queue: q.name, reason: "a live version still sends to it; a later deploy deletes it once unbound and empty" });
      continue;
    }
    const age = o.deployedAt === undefined ? undefined : now - o.deployedAt;
    if (age === undefined || !(age >= PARTITION_DELETE_GRACE_MS)) {
      const min = PARTITION_DELETE_GRACE_MS / 60_000;
      out.kept.push({
        queue: q.name,
        reason: age === undefined ? `the live deployment's age is unknown; it is deleted once that deployment is ${min} min old` : `too soon after the shrink (the live deployment is ${Math.max(0, Math.floor(age / 60_000))} min old; it is deleted once that is ${min} min)`,
      });
      continue;
    }
    // "best-effort metrics ... may be approximate" (https://developers.cloudflare.com/api/resources/queues/methods/get_metrics):
    // only an answer that says empty on every count deletes; `oldest_message_timestamp_ms` is 0 when unknown.
    const m = await client.request<{ backlog_count?: number; backlog_bytes?: number; oldest_message_timestamp_ms?: number }>("GET", `/queues/${id}/metrics`);
    const backlog = m.success ? m.result?.backlog_count : undefined;
    if (!m.success || backlog !== 0 || (m.result?.backlog_bytes ?? 0) !== 0 || !!m.result?.oldest_message_timestamp_ms) {
      out.kept.push({ queue: q.name, reason: m.success ? `not empty (${backlog ?? "unknown"} message${backlog === 1 ? "" : "s"}): still draining` : `its backlog could not be read (${m.status})` });
      continue;
    }
    const consumers = (await client.call<Consumer[]>("GET", `/queues/${id}/consumers`)) ?? [];
    // Any consumer that is not this Worker (another script, or an http_pull consumer without one) keeps the queue.
    const foreign = consumers.find((k) => consumerScript(k) !== worker);
    if (foreign) {
      out.kept.push({ queue: q.name, reason: `consumed by ${describeConsumer(foreign)}, not ${worker}` });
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

/**
 * `ember destroy`: deletes the queue unless a consumer other than `worker` still reads it (a queue another script
 * consumes is skipped, as the deploy leaves it alone). Never throws: the outcome says why a queue was kept.
 */
export async function deleteEnvQueue(client: CfClient, q: QueueRow, worker: string): Promise<{ deleted: true } | { deleted: false; reason: string }> {
  const c = await client.request<Consumer[]>("GET", `/queues/${q.queue_id}/consumers`);
  if (!c.success) return { deleted: false, reason: `its consumers could not be read (${c.errors.map((e) => e.message).join("; ") || c.status})` };
  const foreign = (c.result ?? []).find((k) => consumerScript(k) !== worker);
  if (foreign) return { deleted: false, reason: `consumed by ${describeConsumer(foreign)}, not ${worker}` };
  const d = await client.request("DELETE", `/queues/${q.queue_id}`);
  if (d.success || d.status === 404) return { deleted: true };
  return { deleted: false, reason: d.errors.map((e) => e.message).join("; ") || String(d.status) };
}
