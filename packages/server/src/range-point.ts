// Static placement only (#225). Call after shard admission and validation of the original point.
// The owner must check the exact document and its assigned token in the same turn as the read.
import type { RangeCache } from "./range-cache.ts";
import type { RangeRoute, RangeTable } from "./range-map.ts";

export type RangePoint = Readonly<{ table: string; id: string; token: number; candidate?: number | undefined }>;
export type PointSource = "hint" | "locator" | "forward";
export type PointProof<T> =
  | { kind: "found"; value: T }
  | { kind: "missing" } // only the original locator can prove absence from an empty lookup
  | { kind: "deleted" } // durable evidence of deletion at the assigned token
  | { kind: "unknown" } // no placement evidence (including an empty local lookup away from the locator)
  | { kind: "forward"; token: number };
type Answer<T> = { ok: true; value: T } | { ok: false; code: "WrongRange" };

const token16 = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n >= 0 && n < 65536;
const MAX_HINTS = 32;

/** Hints live only as long as the exact validated map object. A delayed fill can never seed a new
 * generation or a new map after eviction. Cache no documents, identities, negative answers or grants. */
export class RangePointReader {
  private readonly hints = new WeakMap<RangeTable, Map<string, number>>();

  constructor(private readonly cache: RangeCache) {}

  async read<T>(shard: string, { table, id, token, candidate }: RangePoint,
    send: (route: RangeRoute, source: PointSource) => Promise<Answer<PointProof<T>>>): Promise<Answer<T | null>> {
    if (!table || !id || !token16(token)) throw new Error("Invalid range point");
    const key = table.length + id.length <= 256 ? JSON.stringify([table, id, token]) : undefined;
    let map = await this.cache.get(shard);
    // No async-index candidate survives a map refresh. A WrongRange anywhere consumes the
    // one directory retry for this request. Re-establish placement at the original locator.
    for (let attempt = 0; ; attempt++) {
      const cached = key ? this.hints.get(map)?.get(key) : undefined;
      const hint = attempt === 0 ? cached ?? candidate : undefined;
      let next = token16(hint) && hint !== token ? hint : token;
      let source: PointSource = next === token ? "locator" : "hint";
      for (;;) {
        const answer = await send(map.route(next), source);
        if (!answer.ok) {
          if (attempt || answer.code !== "WrongRange") return answer;
          map = await this.cache.refresh(shard);
          break;
        }
        const proof = answer.value;
        let hints = this.hints.get(map);
        if (proof.kind === "found") {
          if (key && next !== token) {
            if (!hints) this.hints.set(map, hints = new Map());
            hints.delete(key);
            if (hints.size === MAX_HINTS) hints.delete(hints.keys().next().value!);
            hints.set(key, next);
          }
          return { ok: true, value: proof.value };
        }
        if (source === "hint") {
          // A stale candidate can neither answer missing nor send us down a forwarding chain.
          if (key && hints?.get(key) === next) hints.delete(key);
          next = token;
          source = "locator";
          continue;
        }
        if (proof.kind === "deleted" || (source === "locator" && proof.kind === "missing")) return { ok: true, value: null };
        if (source !== "locator" || proof.kind !== "forward" || !token16(proof.token) || proof.token === token)
          throw new Error("Unresolved range placement");
        next = proof.token;
        source = "forward";
      }
    }
  }
}
