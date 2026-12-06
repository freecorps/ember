// Queue partitions (#219, PLAN §8, contracts.md "Queue partitions"): the action-job and indexing queues can be split
// into P queues so one environment is not capped by one queue's throughput. `ember deploy` sets the Worker var
// `EMBER_QUEUE_PARTITIONS` = P only when P > 1, and binds:
//
//   partition 0      queue ember-<project>-<env>-actions / -indexing   binding EMBER_ACTIONS / EMBER_INDEXING   (as before)
//   partition i ≥ 1  queue ember-<project>-<env>-act-<i> / -idx-<i>    binding EMBER_ACTIONS_<i> / EMBER_INDEXING_<i>
//
// A shard's messages always go to partition `partitionOf(shard, P)` (`@freecorps/ember-server`), so one shard's jobs
// stay in one queue and the consumer's per-shard claim/settle batching is unchanged. Without the var (or P = 1) the
// producer is exactly the one used before partitions. A partition whose binding is missing (a Worker version older
// or newer than its bindings during a gradual deploy, or a shrink) falls back to partition 0, counted
// (`recordQueueEvent`, metrics.ts). The consumer tells messages apart by shape, not by queue name, so every partition
// is handled like partition 0; only component queues are matched by name (worker.ts).

import { partitionOf } from "@freecorps/ember-server";
import { recordQueueEvent, type QueueEventKind } from "./metrics.ts";

/** Worker var holding P (decimal string, set by `ember deploy` only when P > 1). */
export const QUEUE_PARTITIONS_VAR = "EMBER_QUEUE_PARTITIONS";
/** The largest P `ember.json` `queues.partitions` accepts. */
export const MAX_QUEUE_PARTITIONS = 32;

export type PartitionedQueue = "actions" | "indexing";

const BASE_BINDING: Record<PartitionedQueue, string> = { actions: "EMBER_ACTIONS", indexing: "EMBER_INDEXING" };

/** P from `EMBER_QUEUE_PARTITIONS`: an integer 1..32 (a decimal string, or a number); absent or anything else: 1. */
export function queuePartitions(env: Record<string, unknown>): number {
  const raw = env[QUEUE_PARTITIONS_VAR];
  if (raw === undefined || raw === null) return 1;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^[1-9][0-9]?$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n >= 1 && n <= MAX_QUEUE_PARTITIONS ? n : 1;
}

/** The producer binding of partition `i`: `EMBER_ACTIONS` / `EMBER_INDEXING` for 0, `…_<i>` after it. */
export function partitionBinding(queue: PartitionedQueue, i: number): string {
  return i === 0 ? BASE_BINDING[queue] : `${BASE_BINDING[queue]}_${i}`;
}

export interface QueueRoute {
  /** The binding to send to: partition `partition`'s (undefined when partition 0 is not bound either). */
  producer: unknown;
  /** The partition sent to. */
  partition: number;
  /** The shard's partition (`partitionOf(shard, P)`): differs from `partition` on a fallback to 0. */
  target: number;
}

const warned = new Set<string>();

/** Where `shard`'s messages for `queue` go (see the header). One hash per call, none with P = 1. */
export function routeQueue(env: Record<string, unknown>, queue: PartitionedQueue, shard: string): QueueRoute {
  const base = env[BASE_BINDING[queue]];
  const p = queuePartitions(env);
  const target = p === 1 ? 0 : partitionOf(shard, p);
  if (target === 0) return { producer: base, partition: 0, target };
  const name = partitionBinding(queue, target);
  const own = env[name];
  if (own) return { producer: own, partition: target, target };
  if (!warned.has(name)) {
    warned.add(name);
    console.warn(`ember: ${name} is not bound (${QUEUE_PARTITIONS_VAR}=${p}): its shards' messages go to partition 0 (${BASE_BINDING[queue]}) until it is`);
  }
  return { producer: base, partition: 0, target };
}

/**
 * Counts a send of `messages` messages through `route` (metrics.ts `recordQueueEvent`): a fallback to partition 0
 * always (whatever the outcome), a failed send when `error` is given. Nothing on a successful send to its own
 * partition (the common case writes no point).
 */
export function countQueueSend(env: Record<string, unknown>, queue: PartitionedQueue, shard: string, route: QueueRoute, messages: number, error?: unknown): void {
  const record = (event: QueueEventKind, errorCode?: string) =>
    recordQueueEvent(env, { queue, event, shard, partition: route.partition, target: route.target, messages, ...(errorCode ? { errorCode } : {}) });
  if (route.partition !== route.target) record("fallback");
  if (error !== undefined) record("send_failed", errorCodeOf(error));
}

function errorCodeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === "string" && name ? name : "dispatch_failed";
}
