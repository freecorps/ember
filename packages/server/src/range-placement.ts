// #225. A single owner holds the row and its immutable locator. A forwarding entry
// represents an exception, including where to prove its deletion after the row is gone.
import type { PointProof, PointSource } from "./range-point.ts";

export type Forward = { token: number; deleted: boolean };

export function exception(locator: number, token: number, deleted: boolean): Forward | undefined {
  return locator === token ? undefined : { token, deleted };
}

/** The caller reads the exact physical table and id in one turn. Never prove absence from
 * a hint. A reattachment between hops can leave an old forward with no answer. */
export function localProof<T>(locator: number, asked: number, source: PointSource,
  row: { token: number; value: T } | undefined, forward: Forward | undefined): PointProof<T> {
  if ((source === "locator") !== (asked === locator)) return { kind: "unknown" };
  if (forward && (forward.token === locator || forward.deleted !== !row || (row && row.token !== forward.token)))
    return { kind: "unknown" };
  if (!forward && row && row.token !== locator) return { kind: "unknown" };
  if (row && asked === row.token) return { kind: "found", value: row.value };
  if (source === "locator") return forward ? { kind: "forward", token: forward.token } : { kind: "missing" };
  if (source === "forward" && forward?.deleted && forward.token === asked) return { kind: "deleted" };
  return { kind: "unknown" };
}
