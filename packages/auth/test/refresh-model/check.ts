/**
 * Breadth-first search over the model's canonical states (docs/design/auth-refresh.md §8). States are deduplicated by a
 * 64-bit hash of their canonical JSON (hash compaction: a collision can only hide a state, never invent a violation).
 * If the hash behaved as uniform and independent values, the chance that any two of n states collide would be about
 * n² / 2⁶⁵ (the birthday estimate): below 1e-7 for every facet (< 10⁶ states). That is an estimate for an idealized
 * hash, not a guarantee for this fixed function, so "complete" means exhaustive within its bounds unless a collision hid
 * a state. Parents are kept by hash so a violation comes back with its trace. The deadline is checked between
 * expansions only: a search whose frontier is exhausted is complete, however long its last expansion took.
 */
import { hashState, initial, successors, Violation, type Config, type Inv, type St } from "./model.ts";

export interface Result {
  states: number;
  ms: number;
  complete: boolean;
  violation: { inv: Inv; msg: string; trace: string[] } | null;
}

class Visited64 {
  size = 0;
  private cap: number;
  private mask: number;
  private slots: Int32Array;
  private k1: Uint32Array;
  private k2: Uint32Array;
  private parent: Int32Array;
  private labels: string[];

  constructor(initialCap = 4096) {
    this.cap = initialCap;
    this.mask = initialCap - 1;
    this.slots = new Int32Array(initialCap).fill(-1);
    const maxItems = Math.ceil(initialCap * 0.65);
    this.k1 = new Uint32Array(maxItems);
    this.k2 = new Uint32Array(maxItems);
    this.parent = new Int32Array(maxItems);
    this.labels = new Array(maxItems);
  }

  private grow() {
    const newCap = this.cap * 2;
    const newMask = newCap - 1;
    const newSlots = new Int32Array(newCap).fill(-1);
    const oldK1 = this.k1;
    const oldK2 = this.k2;
    for (let id = 0; id < this.size; id++) {
      let idx = oldK1[id]! & newMask;
      while (newSlots[idx]! !== -1) idx = (idx + 1) & newMask;
      newSlots[idx] = id;
    }
    this.cap = newCap;
    this.mask = newMask;
    this.slots = newSlots;
    const newMax = Math.ceil(newCap * 0.65);
    const nk1 = new Uint32Array(newMax);
    const nk2 = new Uint32Array(newMax);
    const np = new Int32Array(newMax);
    nk1.set(oldK1.subarray(0, this.size));
    nk2.set(oldK2.subarray(0, this.size));
    np.set(this.parent.subarray(0, this.size));
    this.k1 = nk1;
    this.k2 = nk2;
    this.parent = np;
  }

  add(h1: number, h2: number, parentId: number, label: string): number {
    if (this.size >= this.k1.length) this.grow();
    let idx = h1 & this.mask;
    const slots = this.slots;
    const k1 = this.k1;
    const k2 = this.k2;
    while (true) {
      const existing = slots[idx]!;
      if (existing === -1) {
        const id = this.size++;
        slots[idx] = id;
        k1[id] = h1;
        k2[id] = h2;
        this.parent[id] = parentId;
        this.labels[id] = label;
        return id;
      }
      if (k1[existing] === h1 && k2[existing] === h2) return -1;
      idx = (idx + 1) & this.mask;
    }
  }

  trace(id: number, last: string): string[] {
    const out = [last];
    for (let x = id; x >= 0 && this.parent[x]! >= 0; x = this.parent[x]!) out.push(this.labels[x]!);
    return out.reverse();
  }
}

export function explore(cfg: Config, o: { maxMs: number; maxStates?: number; now?: () => number }): Result {
  const now = o.now ?? Date.now;
  const t0 = now();
  const sameSkew = cfg.skews.every((k) => k === cfg.skews[0]);
  const visited = new Visited64();
  let frontier: Array<[number, St]> = [];
  for (const s of initial(cfg)) {
    const [h1, h2] = hashState(cfg, s, sameSkew);
    const id = visited.add(h1, h2, -1, "init");
    if (id !== -1) frontier.push([id, s]);
  }
  const late = () => now() - t0 > o.maxMs;
  const timeout = (): Result => ({ states: visited.size, ms: now() - t0, complete: false, violation: null });
  while (frontier.length) {
    const next: Array<[number, St]> = [];
    for (let i = 0; i < frontier.length; i++) {
      const [id, s] = frontier[i]!;
      if (late() || (o.maxStates && visited.size > o.maxStates)) return timeout();
      let succ;
      try {
        succ = successors(cfg, s);
      } catch (e) {
        if (!(e instanceof Violation)) throw e;
        return { states: visited.size, ms: now() - t0, complete: false, violation: { inv: e.inv, msg: e.message, trace: visited.trace(id, (e as Violation & { label?: string }).label ?? "?") } };
      }
      for (let j = 0; j < succ.length; j++) {
        const [label, n] = succ[j]!;
        const [h1, h2] = hashState(cfg, n, sameSkew);
        const nid = visited.add(h1, h2, id, label);
        if (nid === -1) continue;
        next.push([nid, n]);
      }
    }
    frontier = next;
  }
  return { states: visited.size, ms: now() - t0, complete: true, violation: null };
}
