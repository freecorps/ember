// Whether a history can have happened, from what the clients saw alone (docs/design/simulation.md "The checker").
//
// Every value is written once, so a list says who appended to it and in what order, and a register's writer says what it
// overwrote. That gives the edges of Adya's dependency graph without a search, as Elle does: who wrote what another read (wr), who
// wrote after whom (ww), who read what another then overwrote (rw). With an edge from each operation to those that began after it
// had ended, a cycle is a history that no serial order explains: not strictly serializable. It asks nothing about ranges, so
// it holds one object, and many, to the same.
import type { Seen, Step } from "./app.ts";

export interface Op {
  id: number;
  /** `job`: steps that a mutation scheduled. `live`: a value that a subscription gave. */
  kind: "txn" | "job" | "query" | "live";
  steps: Step[];
  /** What each step gave; absent when no answer came. */
  seen?: Seen[];
  /** `failed`: none of it may have happened. `unknown`: it may have. */
  outcome: "ok" | "failed" | "unknown";
  /** Events of the run. `end` is Infinity while nobody knows that it ended. */
  begin: number;
  end: number;
  /** `live`: which subscription. */
  of?: number;
  /** `job`: it has to have run by the end. */
  owed?: boolean;
}

const show = (o: Op) => `${o.kind} ${o.id}${o.of === undefined ? "" : ` of subscription ${o.of}`} [${o.steps.map((s, i) => `${s.f} ${s.k}${s.f === "read" ? "" : ` ${s.v}`}${o.seen && o.seen[i] !== null ? ` -> ${JSON.stringify(o.seen[i])}` : ""}`).join(", ")}] ${o.outcome} (${o.begin} to ${o.end})`;

/** What is wrong with the history, or null. `final`: a read of every key, once all had ended. */
export function check(history: readonly Op[], final: Op): string | null {
  const ops = [...history, final];
  const writer = new Map<string, Op>();
  const at = (k: string, value: number) => `${k}=${value}`;
  for (const o of ops) for (const s of o.steps) if (s.f !== "read") writer.set(at(s.k, s.v), o);

  /** What `o` read after removing its own earlier writes. */
  type Found = { o: Op; k: string; value: Seen };
  const visible = new Set<Op>();
  const lists = new Map<string, Found[]>();
  const registers = new Map<string, Found[]>();
  /** Of a register, per writer whose answer came: the value that it overwrote. */
  const after = new Map<string, number | null>();
  const blind = new Set<string>();
  const add = (to: Map<string, Found[]>, f: Found) => void (to.get(f.k) ?? to.set(f.k, []).get(f.k)!).push(f);

  for (const o of ops) {
    if (o.outcome === "failed") continue;
    const own = new Map<string, number[]>();
    for (const [i, s] of o.steps.entries()) {
      const wrote = own.get(s.k) ?? [];
      if (s.f !== "read") own.set(s.k, [...wrote, s.v]);
      if (!o.seen) {
        if (s.f === "write" && !wrote.length) blind.add(s.k);
        continue;
      }
      const seen = o.seen[i]!;
      if (s.k[0] === "w") {
        if (s.f === "write") after.set(at(s.k, s.v), seen as number | null);
        if (!wrote.length) add(registers, { o, k: s.k, value: seen });
        else if (seen !== wrote.at(-1)) return `${show(o)}\n  does not see its own write of ${s.k}`;
      } else if (s.f === "read") {
        const list = seen as number[];
        const others = list.slice(0, list.length - wrote.length);
        if (wrote.some((x, j) => list[others.length + j] !== x)) return `${show(o)}\n  does not see its own appends to ${s.k}`;
        add(lists, { o, k: s.k, value: others });
      }
    }
  }

  // ------------------------------------------------------------------------------------------------ the graph
  const edges: Array<Array<[to: number, why: string]>> = [];
  const nodes: string[] = [];
  const numbers = new Map<Op, number>();
  const node = (name: string) => (edges.push([]), nodes.push(name) - 1);
  const of = (o: Op) => {
    let n = numbers.get(o);
    if (n === undefined) numbers.set(o, (n = node(show(o))));
    return n;
  };
  const edge = (a: Op, b: Op, why: string) => void (a !== b && edges[of(a)]!.push([of(b), why]));

  for (const [k, found] of lists) {
    const longest = found.reduce((a, b) => ((b.value as number[]).length > (a.value as number[]).length ? b : a));
    const order = longest.value as number[];
    if (new Set(order).size !== order.length) return `${show(longest.o)}\n  a value is in ${k} twice: a mutation ran twice`;
    const by: Op[] = [];
    for (const x of order) {
      const w = writer.get(at(k, x));
      if (!w) return `${show(longest.o)}\n  ${k} holds ${x}, which nobody wrote`;
      if (w.outcome === "failed") return `${show(longest.o)}\n  ${k} holds ${x} of a mutation that failed: ${show(w)}`;
      visible.add(w);
      by.push(w);
    }
    const positions = new Map<number, number>(order.map((x, i) => [x, i]));
    for (const w of new Set(by)) {
      let previous = -1;
      for (const s of w.steps) if (s.k === k && s.f === "append") {
        const index = positions.get(s.v);
        if (index === undefined) continue; // Checked against the final read below.
        if (index <= previous) return `${show(w)}\n  wrong append order in ${k}`;
        previous = index;
      }
    }
    for (const { o, value } of found) {
      const list = value as number[];
      const n = list.length;
      if (list.some((x, i) => x !== order[i])) return `two orders of ${k}:\n  ${show(o)}\n  ${show(longest.o)}`;
      if (by.indexOf(o) >= 0 && by.indexOf(o) < n) return `${show(o)}\n  sees its own future append to ${k}`;
      if (n > 0 && n < order.length && by[n - 1] === by[n]) return `${show(o)}\n  sees a part of what one mutation appended to ${k}: ${show(by[n]!)}`;
      if (n > 0) edge(by[n - 1]!, o, `wrote ${k}=${order[n - 1]}, which was read by`);
      if (n < order.length) edge(o, by[n]!, `read ${k} before the append of ${order[n]} by`);
    }
    for (let i = 1; i < by.length; i++) edge(by[i - 1]!, by[i]!, `appended to ${k} before`);
  }

  for (const [k, found] of registers) {
    const next = new Map<number | null, number>();
    for (const [written, was] of after) {
      if (!written.startsWith(`${k}=`)) continue;
      const v = Number(written.slice(k.length + 1));
      const other = next.get(was);
      if (other !== undefined) return `two writes of ${k} overwrote the same value ${was}: one was lost\n  ${show(writer.get(at(k, other))!)}\n  ${show(writer.get(at(k, v))!)}`;
      next.set(was, v);
    }
    for (const { o, value } of found) {
      const v = value as number | null;
      if (v !== null) {
        const w = writer.get(at(k, v));
        if (!w) return `${show(o)}\n  ${k} holds ${v}, which nobody wrote`;
        if (w.outcome === "failed") return `${show(o)}\n  ${k} holds ${v} of a mutation that failed: ${show(w)}`;
        if (w === o) return `${show(o)}\n  sees its own future write to ${k}`;
        visible.add(w);
        // A write whose value its own transaction then overwrote is nobody else's to see.
        const last = w.steps.findLast((s) => s.f === "write" && s.k === k) as { v: number };
        if (last.v !== v) return `${show(o)}\n  sees ${k}=${v} from the middle of ${show(w)}`;
        edge(w, o, `wrote ${k}=${v}, which was read by`);
      }
      const then = next.get(v);
      if (then !== undefined) edge(o, writer.get(at(k, then))!, `read ${k} before the write of ${then} by`);
    }
  }

  // ------------------------------------------------------------------------------------------------ nothing is lost
  const last = new Map(final.steps.map((s, i) => [s.k, final.seen![i]!]));
  for (const o of ops) {
    const must = o.outcome === "ok" && o.kind === "txn" ? "answered" : o.kind === "job" && o.owed ? "is a job of a mutation that was answered" : visible.has(o) ? "was observed" : null;
    if (!must) continue;
    for (const s of o.steps) {
      if (s.f === "append" && !(last.get(s.k) as number[]).includes(s.v)) return `${show(o)}\n  ${must}, and its append of ${s.v} to ${s.k} is lost`;
      // Who overwrote a register without telling what it held may have overwritten this.
      if (s.f === "write" && !blind.has(s.k) && last.get(s.k) !== s.v && ![...after].some(([w, was]) => was === s.v && w.startsWith(`${s.k}=`))) return `${show(o)}\n  ${must}, and its write of ${s.k}=${s.v} is lost`;
    }
  }

  // ------------------------------------------------------------------------------------------------ time
  // An operation that ended is before all that began later. One node per end keeps the edges few.
  const placed = ops.filter((o) => numbers.has(o));
  const ends = [...new Set(placed.map((o) => o.end))].filter((e) => e !== Infinity).sort((a, b) => a - b);
  const times = ends.map((e) => node(`(event ${e})`));
  for (let i = 1; i < times.length; i++) edges[times[i - 1]!]!.push([times[i]!, "then"]);
  const lastOf = new Map<number, Op>();
  for (const o of placed) {
    if (o.end !== Infinity) edges[of(o)]!.push([times[ends.indexOf(o.end)]!, "ended at"]);
    if (o.kind === "live") {
      // What a subscription shows may be old, but it never goes back.
      const before = lastOf.get(o.of!);
      if (before) edge(before, o, "was shown before");
      lastOf.set(o.of!, o);
      continue;
    }
    let i = ends.length - 1;
    while (i >= 0 && ends[i]! >= o.begin) i--;
    if (i >= 0) edges[times[i]!]!.push([of(o), "ended before the start of"]);
  }
  const cycle = cycleIn(edges);
  return cycle && `no serial order explains this:\n${cycle.map(([n, why]) => `  ${nodes[n]}\n    ${why}`).join("\n")}\n  ${nodes[cycle[0]![0]]}`;
}

/** A shortest cycle through some node that is on one, or null. */
function cycleIn(edges: ReadonlyArray<ReadonlyArray<[to: number, why: string]>>): Array<[from: number, why: string]> | null {
  // Kahn: what is left has a cycle.
  const incoming = edges.map(() => 0);
  for (const out of edges) for (const [to] of out) incoming[to]!++;
  const free = incoming.flatMap((n, i) => (n === 0 ? [i] : []));
  let left = edges.length;
  for (let n = free.pop(); n !== undefined; n = free.pop()) {
    left--;
    for (const [to] of edges[n]!) if (--incoming[to]! === 0) free.push(to);
  }
  if (left === 0) return null;
  let best: Array<[number, string]> | null = null;
  for (let start = 0; start < edges.length; start++) {
    if (incoming[start] === 0) continue;
    const from = new Map<number, [number, string]>();
    const queue = [start];
    for (const n of queue) {
      if (from.has(start)) break;
      for (const [to, why] of edges[n]!) {
        if (from.has(to) || incoming[to] === 0) continue;
        from.set(to, [n, why]);
        queue.push(to);
      }
    }
    if (!from.has(start)) continue;
    const path: Array<[number, string]> = [];
    let n = start;
    do {
      const step = from.get(n)!;
      path.unshift(step);
      n = step[0];
    } while (n !== start);
    if (!best || path.length < best.length) best = path;
  }
  return best;
}
