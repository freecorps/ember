// Queue partitions (#219, PLAN §8, contracts.md "Queue partitions"): the action-job and indexing queues can be split
// into P queues so one environment is not capped by one queue's throughput. `ember deploy` sets the Worker var
// `EMBER_QUEUE_PARTITIONS` = P only when P > 1, and binds:
//
//   partition 0      queue ember-<project>-<env>-actions / -indexing   binding EMBER_ACTIONS / EMBER_INDEXING   (as before)
//   partition i ≥ 1  queue ember-<project>-<env>-act-<i> / -idx-<i>    binding EMBER_ACTIONS_<i> / EMBER_INDEXING_<i>
//
// A shard's messages always go to partition `partitionOf(shard, P)` (`@freecorps/ember-server`), so one shard's jobs
// stay in one queue and the consumer's per-shard claim/settle batching is unchanged. Without the var (or P = 1) the
// producer is exactly the one used before partitions. A partition whose binding is missing (a configuration that sets
// the var without every partition binding: hand-written or embedded) falls back to partition 0, counted
// (`recordQueueEvent`, metrics.ts). Without partition 0's binding there is no queue at all, as before partitions. A
// send to partition i > 0 that throws is retried once on partition 0 (`sendRouted`). The consumer tells messages apart
// by shape, not by queue name, so every partition is handled like partition 0; only component queues are matched by
// name (worker.ts).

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
  if (Number.isInteger(n) && n >= 1 && n <= MAX_QUEUE_PARTITIONS) return n;
  warnOnce(`${QUEUE_PARTITIONS_VAR}=${String(raw)}`, `ember: ${QUEUE_PARTITIONS_VAR}=${JSON.stringify(raw)} is not an integer 1..${MAX_QUEUE_PARTITIONS}: queues are not partitioned (P = 1)`);
  return 1;
}

/** The producer binding of partition `i`: `EMBER_ACTIONS` / `EMBER_INDEXING` for 0, `…_<i>` after it. */
export function partitionBinding(queue: PartitionedQueue, i: number): string {
  return i === 0 ? BASE_BINDING[queue] : `${BASE_BINDING[queue]}_${i}`;
}

export interface QueueRoute {
  /** The binding to send to: partition `partition`'s (undefined when partition 0 is not bound: no queue). */
  producer: unknown;
  /** The partition sent to. */
  partition: number;
  /** The shard's partition (`partitionOf(shard, P)`): differs from `partition` on a fallback to 0. */
  target: number;
  /** Partition 0's binding: where a failed send to partition `partition` > 0 is retried (`sendRouted`). */
  base: unknown;
}

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/**
 * Where `shard`'s messages for `queue` go (see the header). One hash per call, none with P = 1. `overlay`: the
 * indexing env's `config.externalIndexes.env` overlay (`env` already includes it). When it replaces `EMBER_INDEXING`
 * but not `EMBER_INDEXING_<i>`, partition i falls back to the overlay's `EMBER_INDEXING`, never past the overlay to the
 * Worker's own `EMBER_INDEXING_<i>`.
 */
export function routeQueue(env: Record<string, unknown>, queue: PartitionedQueue, shard: string, overlay?: Record<string, unknown>): QueueRoute {
  const baseName = BASE_BINDING[queue];
  const base = env[baseName];
  const p = queuePartitions(env);
  if (!base) {
    // No partition 0, no queue: what a Worker without `EMBER_ACTIONS` / `EMBER_INDEXING` does (the shard runs the
    // action jobs / delivers the index batches itself), whatever partition bindings there are.
    if (p > 1) warnOnce(baseName, `ember: ${baseName} is not bound (${QUEUE_PARTITIONS_VAR}=${p}): no ${queue} queue is used, partitions included (as without ${baseName})`);
    return { producer: undefined, partition: 0, target: 0, base };
  }
  const target = p === 1 ? 0 : partitionOf(shard, p);
  if (target === 0) return { producer: base, partition: 0, target, base };
  const name = partitionBinding(queue, target);
  const masked = overlay !== undefined && overlay[baseName] !== undefined && overlay[name] === undefined;
  const own = masked ? undefined : env[name];
  if (own) return { producer: own, partition: target, target, base };
  warnOnce(
    name,
    masked
      ? `ember: config.externalIndexes.env replaces ${baseName} but not ${name}: its shards' messages go to the overlay's ${baseName} (partition 0)`
      : `ember: ${name} is not bound (${QUEUE_PARTITIONS_VAR}=${p}): its shards' messages go to partition 0 (${baseName}) until it is`,
  );
  return { producer: base, partition: 0, target, base };
}

/**
 * Sends `messages` messages through `route` (`send` does the actual `send` / `sendBatch` on the binding it is given).
 * A send to partition i > 0 that throws is retried once, right away, on partition 0 (its queue is consumed by the same
 * handler, and one shard's messages in two queues are still claimed and settled one by one). Counted (`countQueueSend`):
 * each failed send, and the retry as a fallback. Resolves to null once a send went through, else to the last error.
 */
export async function sendRouted(
  env: Record<string, unknown>,
  queue: PartitionedQueue,
  shard: string,
  route: QueueRoute,
  messages: number,
  send: (producer: unknown) => Promise<unknown>,
): Promise<{ error: unknown } | null> {
  let failure: { error: unknown } | null = null;
  try {
    await send(route.producer);
  } catch (error) {
    failure = { error };
  }
  // Counted after the send, outside its `try`: counting never turns a send that went through into a failed one.
  if (route.partition !== route.target || failure) countQueueSend(env, queue, shard, route, messages, failure ?? undefined);
  if (!failure || route.partition === 0 || !route.base) return failure;
  const retry: QueueRoute = { ...route, producer: route.base, partition: 0 };
  failure = null;
  try {
    await send(route.base);
  } catch (error) {
    failure = { error };
  }
  countQueueSend(env, queue, shard, retry, messages, failure ?? undefined);
  return failure;
}

/**
 * Counts a send of `messages` messages through `route` (metrics.ts `recordQueueEvent`): a fallback to partition 0
 * always (whatever the outcome), a failed send when `failure` is given. Nothing on a successful send to its own
 * partition (the common case writes no point). Never throws.
 */
export function countQueueSend(env: Record<string, unknown>, queue: PartitionedQueue, shard: string, route: QueueRoute, messages: number, failure?: { error: unknown }): void {
  try {
    const record = (event: QueueEventKind, errorCode?: string) =>
      recordQueueEvent(env, { queue, event, shard, partition: route.partition, target: route.target, messages, ...(errorCode ? { errorCode } : {}) });
    if (route.partition !== route.target) record("fallback");
    if (failure) record("send_failed", errorCodeOf(failure.error));
  } catch (e) {
    console.error("ember: queue send count failed", e);
  }
}

function errorCodeOf(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  const name = (e as { name?: unknown } | null)?.name;
  return typeof name === "string" && name ? name : "dispatch_failed";
}
