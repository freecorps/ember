// #225. Static owners, within retention. Only after logical authorization and
// guarded owner admission. No receipt may authorize a different request.
import type { RangeRoute } from "./range-map.ts";

type Request = Readonly<{ identity: string; clientId: string; mid: string }>;
export type RangeRetryKey = Readonly<{ key: string; token: number }>;
export type RangeOutcome = RangeRetryKey & Readonly<{ result: string }>;
// The trusted activation supplies "fresh" only when there was no prior shard.
// A frozen lookup binds even a miss to the exact request. Null is uncertainty.
export type RangePrior = "fresh" | (RangeRetryKey & Readonly<{ result: string | null }>) | null;

/** Keep the initial token with the result, outside the dedup key. Neither the
 * current owner nor the map version identifies a mutation. Use the wire mid
 * already encoded by the transport, including quotes for a string id. */
export function rangeRetryKey({ shard, generation, token }: Pick<RangeRoute, "shard" | "generation" | "token">,
  { identity, clientId, mid }: Request): RangeRetryKey {
  if (!shard || typeof shard !== "string" || !Number.isSafeInteger(generation) || generation < 1 ||
      !Number.isInteger(token) || token < 0 || token >= 65536 ||
      typeof identity !== "string" || typeof clientId !== "string" || typeof mid !== "string")
    throw new Error("Invalid range mutation identity");
  return { key: JSON.stringify([shard, generation, identity, clientId, mid]), token };
}

export type RangeRetry = { kind: "refuse" } | { kind: "execute" } | { kind: "replay"; result: string };

/** A failed lookup is never a miss. A live outcome and a frozen hit for
 * the same request contradict the activation invariant. Consult placement
 * only on a verified miss, inside the same turn as any new effect. */
export function rangeRetry(request: RangeRetryKey, stored: RangeOutcome | null, prior: RangePrior,
  local: () => boolean): RangeRetry {
  const matches = (r: RangeRetryKey) => r.key === request.key && r.token === request.token;
  const refused = { kind: "refuse" } as const;
  if (!prior || (prior !== "fresh" && !matches(prior))) return refused;
  const old = prior === "fresh" ? null : prior.result;
  if (stored !== null) {
    if (!stored || !matches(stored) || old !== null || typeof stored.result !== "string" || !stored.result) return refused;
    return { kind: "replay", result: stored.result };
  }
  if (old !== null) return typeof old === "string" && old ? { kind: "replay", result: old } : refused;
  return local() === true ? { kind: "execute" } : refused;
}

/** Direct results have one full period of retention, then expire at the
 * next boundary. Generation zero is an empty predecessor at time zero. */
export function rangeOutcomeGeneration(now: number, period: number) {
  const generation = 1 + Math.floor(now / period);
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(period) || period < 1 ||
      !Number.isSafeInteger(generation)) throw new Error("Invalid outcome clock");
  return generation;
}

/** Validate the stored pair before deciding whether any result is live.
 * Apply the rotation only with a new effect, never on lookup or replay. */
export function rangeOutcomePlan(pair: readonly number[], now: number, period: number) {
  const current = rangeOutcomeGeneration(now, period);
  const [a, b] = pair;
  if (pair.length !== 2 || a === undefined || !Number.isSafeInteger(a) || a < 0 || b !== a + 1 || b > current)
    throw new Error("Invalid outcome generations");
  const live = [current - 1, current];
  return { current, read: pair.filter(n => live.includes(n)),
    drop: pair.filter(n => !live.includes(n)), create: live.filter(n => !pair.includes(n)) };
}
