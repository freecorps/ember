/**
 * Breadth-first search over the model's canonical states (docs/design/auth-refresh.md §8). States are deduplicated by a
 * 64-bit hash of their canonical JSON (hash compaction: a collision can only hide a state, never invent a violation).
 * If the hash behaved as uniform and independent values, the chance that any two of n states collide would be about
 * n² / 2⁶⁵ (the birthday estimate): below 1e-7 for every facet (< 10⁶ states). That is an estimate for an idealized
 * hash, not a guarantee for this fixed function, so "complete" means exhaustive within its bounds unless a collision hid
 * a state. Parents are kept by hash so a violation comes back with its trace. The deadline is checked between
 * expansions only: a search whose frontier is exhausted is complete, however long its last expansion took.
 */
import { canon, initial, successors, Violation, type Config, type Inv, type St } from "./model.ts";

export interface Result {
  states: number;
  ms: number;
  complete: boolean;
  violation: { inv: Inv; msg: string; trace: string[] } | null;
}

/** cyrb53's two 32-bit lanes, both kept: a 64-bit key. */
function hash64(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36)}.${(h1 >>> 0).toString(36)}`;
}

export function explore(cfg: Config, o: { maxMs: number; maxStates?: number; now?: () => number }): Result {
  const now = o.now ?? Date.now;
  const t0 = now();
  const parent = new Map<string, [string, string]>();
  let frontier: Array<[string, St]> = [];
  for (const s of initial(cfg)) {
    const h = hash64(canon(cfg, s));
    if (!parent.has(h)) {
      parent.set(h, ["", "init"]);
      frontier.push([h, s]);
    }
  }
  const trace = (h: string, last: string) => {
    const out = [last];
    for (let x = parent.get(h); x && x[0] !== ""; x = parent.get(x[0])) out.push(x[1]);
    return out.reverse();
  };
  const late = () => now() - t0 > o.maxMs;
  const timeout = (): Result => ({ states: parent.size, ms: now() - t0, complete: false, violation: null });
  while (frontier.length) {
    const next: Array<[string, St]> = [];
    for (const [h, s] of frontier) {
      if (late() || (o.maxStates && parent.size > o.maxStates)) return timeout();
      let succ;
      try {
        succ = successors(cfg, s);
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        return { states: parent.size, ms: now() - t0, complete: false, violation: { inv: e.inv, msg: e.message, trace: trace(h, (e as Violation & { label?: string }).label ?? "?") } };
      }
      for (const [label, n] of succ) {
        const hn = hash64(canon(cfg, n));
        if (parent.has(hn)) continue;
        parent.set(hn, [h, label]);
        next.push([hn, n]);
      }
    }
    frontier = next;
  }
  return { states: parent.size, ms: now() - t0, complete: true, violation: null };
}
