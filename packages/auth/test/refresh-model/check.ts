/**
 * Breadth-first search over the model's canonical states (docs/design/auth-refresh.md §8). States are deduplicated by a
 * 53-bit hash of their canonical JSON (hash compaction: a collision can only hide a state, never invent a violation);
 * parents are kept by hash so a violation comes back with its trace.
 */
import { canon, initial, successors, Violation, type Config, type Inv, type St } from "./model.ts";

export interface Result {
  states: number;
  ms: number;
  complete: boolean;
  violation: { inv: Inv; msg: string; trace: string[] } | null;
}

function cyrb53(str: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function explore(cfg: Config, o: { maxMs: number; maxStates?: number }): Result {
  const t0 = Date.now();
  const parent = new Map<number, [number, string]>();
  let frontier: Array<[number, St]> = [];
  for (const s of initial(cfg)) {
    const h = cyrb53(canon(cfg, s));
    if (!parent.has(h)) {
      parent.set(h, [-1, "init"]);
      frontier.push([h, s]);
    }
  }
  const trace = (h: number, last: string) => {
    const out = [last];
    for (let x = parent.get(h); x && x[0] !== -1; x = parent.get(x[0])) out.push(x[1]);
    return out.reverse();
  };
  while (frontier.length) {
    const next: Array<[number, St]> = [];
    for (const [h, s] of frontier) {
      if (Date.now() - t0 > o.maxMs || (o.maxStates && parent.size > o.maxStates)) return { states: parent.size, ms: Date.now() - t0, complete: false, violation: null };
      let succ;
      try {
        succ = successors(cfg, s);
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        return { states: parent.size, ms: Date.now() - t0, complete: false, violation: { inv: e.inv, msg: e.message, trace: trace(h, (e as Violation & { label?: string }).label ?? "?") } };
      }
      for (const [label, n] of succ) {
        const hn = cyrb53(canon(cfg, n));
        if (parent.has(hn)) continue;
        parent.set(hn, [h, label]);
        next.push([hn, n]);
      }
    }
    frontier = next;
  }
  return { states: parent.size, ms: Date.now() - t0, complete: true, violation: null };
}
