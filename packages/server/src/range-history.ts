// #225. Trusted inventory taken after drain, retained outside the source.
// The activation id is unique to the freeze, even across retries of a deploy.
import { decodeJson } from "@freecorps/ember-values";
import { wellFormed } from "./directory.ts";
import { rangeRetryKey } from "./range-retry.ts";

export type FrozenRange = Readonly<{
  shard: string; generation: number; activation: string; sealer: string;
  schema: string; epoch: string; version: number;
  dedup: number; previous: boolean; ringRows: number;
}>;

const uuid = (s: string) => typeof s === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

export function frozenRangeMarker(pin: FrozenRange): string {
  const { shard, generation, activation, sealer, schema, epoch, version, dedup, previous, ringRows } = pin;
  if (typeof shard !== "string" || !shard || wellFormed(shard) !== shard || !count(generation) || !generation ||
      !uuid(activation) || !uuid(sealer) || !uuid(epoch) || typeof schema !== "string" || !/^[0-9a-f]{64}$/.test(schema) ||
      !count(version) || !count(dedup) || !dedup || typeof previous !== "boolean" || (dedup > 1 && !previous) ||
      !count(ringRows) || ringRows > version) throw new Error("Invalid frozen range inventory");
  return JSON.stringify(["freeze-v2", shard, generation, activation, sealer, schema, epoch, version, dedup, previous, ringRows]);
}

export type RangeRestart = Readonly<{ marker: string; observer: string }>;

export function rangeObserver(pin: FrozenRange, observer: string): boolean {
  return uuid(observer) && observer !== pin.sealer;
}

/** Both instance ids come from the trusted shard, never the deployment request.
 * The pause must still hold. A receipt alone does not exclude writers. */
export function verifyRangeRestart(inventory: FrozenRange, receipt: RangeRestart | null): boolean {
  if (!receipt) return false;
  // Use the same sealing UUID for the marker and observer comparisons.
  const pin = { ...inventory };
  const { marker, observer } = receipt;
  return marker === frozenRangeMarker(pin) && rangeObserver(pin, observer);
}

/** The caller checks the physical source and reads all stores in the same turn.
 * A missing or conflicting pin is never evidence for a miss. */
export function frozenRangePrior(pin: FrozenRange, marker: unknown, route: Parameters<typeof rangeRetryKey>[0],
  request: Parameters<typeof rangeRetryKey>[1], matches: Iterable<unknown>) {
  if (marker !== frozenRangeMarker(pin) || route.shard !== pin.shard || route.generation !== pin.generation)
    throw new Error("Wrong frozen range source");
  return checkedReply(pin, marker, rangeRetryKey(route, request), request, matches);
}

function checkedReply(pin: FrozenRange, marker: string, key: ReturnType<typeof rangeRetryKey>,
  request: Parameters<typeof rangeRetryKey>[1], matches: Iterable<unknown>) {
  for (const field of [request.identity, request.clientId, request.mid])
    if (wellFormed(field) !== field) throw new Error("Invalid frozen lookup key");
  let result: string | null = null;
  for (const match of matches) {
    if (result !== null || typeof match !== "string" || !match) throw new Error("Invalid frozen outcome");
    const answer = decodeJson(match);
    if (!answer || typeof answer !== "object" || !("ok" in answer)) throw new Error("Invalid frozen response");
    if (answer.ok === true) {
      if (Object.keys(answer).length !== 3 || !("value" in answer) || !("version" in answer) ||
          typeof answer.version !== "number" || !count(answer.version) || answer.version > pin.version)
        throw new Error("Invalid frozen success");
    } else {
      if (answer.ok !== false || Object.keys(answer).length !== 2 || !("error" in answer) ||
          !answer.error || typeof answer.error !== "object" || !("code" in answer.error) ||
          typeof answer.error.code !== "string" || !("message" in answer.error) || typeof answer.error.message !== "string")
        throw new Error("Invalid frozen failure");
    }
    result = match;
  }
  return { ...key, result, marker };
}

export type FrozenReply = Readonly<ReturnType<typeof frozenRangePrior>>;

/** Both ends have their own trusted activation. The marker only binds a
 * reply from a trusted transport, it cannot authenticate the sender. */
export function verifyRangeHistory(activation: "fresh" | FrozenRange, route: Parameters<typeof rangeRetryKey>[0],
  request: Parameters<typeof rangeRetryKey>[1], reply: "fresh" | FrozenReply | null,
  mode: "normal" | "replayOnly" = "normal") {
  // An invalid argument object has no execution route. A miss must never
  // reach the ordinary retry decision, even if the owner has a local row.
  if (activation === "fresh") return mode === "normal" && reply === "fresh" ? "fresh" as const : null;
  if (!reply || reply === "fresh") return null;
  const { marker, key, token, result } = reply;
  if (mode === "replayOnly" && result === null) return null;
  if (marker !== frozenRangeMarker(activation) || route.shard !== activation.shard ||
      route.generation !== activation.generation || token !== route.token) return null;
  const expected = rangeRetryKey(route, request);
  if (key !== expected.key) return null;
  return checkedReply(activation, marker, expected, request, result === null ? [] : [result]);
}
