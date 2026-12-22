/**
 * The explicit-state checker the #235 models share (docs/design/auth-commands.md §12): breadth first over every
 * reachable state (each state once, by its JSON key), the per-step invariants after every transition, and each model's
 * end check (`finish`: a deterministic completion with every fault off) from every state. It stops at the first
 * violation, whose path is then a shortest one. The lineage model (`../lineage-model/model.ts`) has the same shape,
 * written inline; this one is shared by the five models here.
 */

export type Violation = string;
/** How often each mechanism ran on the transitions into new states (shown to run, pinned by the tests). */
export type Counts = Record<string, number>;

export interface Step<S> {
  name: string;
  /** A fault or an environment choice: never taken by `finish`'s completion. */
  fault?: boolean;
  run(s: S, out: Violation[], c: Counts): void;
}

export interface Model<S> {
  initial(): S;
  enabled(s: S): Step<S>[];
  /** End checks from a state (the completion runs on a copy). */
  finish(s: S): Violation[];
  /** The state's key; defaults to its JSON. */
  key?(s: S): string;
}

export interface Result {
  states: number;
  failing: { path: string[]; violations: Violation[] } | null;
  counts: Counts;
}

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const sorted = (c: Counts): Counts => Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));

/** Every reachable state, breadth first; stops at the first violation. */
export function explore<S>(m: Model<S>, limit = 3_000_000): Result {
  const key = m.key ?? ((s: S) => JSON.stringify(s));
  const start = m.initial();
  const seen = new Set<string>([key(start)]);
  let frontier: Array<{ st: S; path: string[] }> = [{ st: start, path: [] }];
  const counts: Counts = {};
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const { st, path } of frontier) {
      const fin = m.finish(st);
      if (fin.length) return { states: seen.size, failing: { path, violations: fin }, counts: sorted(counts) };
      for (const step of m.enabled(st)) {
        const x = clone(st);
        const out: Violation[] = [];
        const c: Counts = {};
        step.run(x, out, c);
        if (out.length) return { states: seen.size, failing: { path: [...path, step.name], violations: out }, counts: sorted(counts) };
        const k = key(x);
        if (seen.has(k)) continue;
        seen.add(k);
        if (seen.size > limit) throw new Error(`state space over ${limit}`);
        for (const [n, v] of Object.entries(c)) counts[n] = (counts[n] ?? 0) + v;
        next.push({ st: x, path: [...path, step.name] });
      }
    }
    frontier = next;
  }
  return { states: seen.size, failing: null, counts: sorted(counts) };
}

/**
 * The completion `finish` runs: the enabled non-fault steps, the first one by `order` (a step name's prefix) each
 * time, until none is enabled or `budget` steps ran. Answers the violations the steps raised, or a non-convergence.
 */
export function complete<S>(m: Pick<Model<S>, "enabled">, st: S, order: readonly string[], budget = 300, skip?: (name: string) => boolean): Violation[] {
  for (let i = 0; ; i++) {
    const steps = m.enabled(st).filter((s) => !s.fault && !skip?.(s.name));
    if (!steps.length) return [];
    if (i >= budget) return [`no convergence within ${budget} steps (enabled: ${steps.map((s) => s.name).join(" | ")})`];
    const next = order.map((k) => steps.find((s) => s.name.startsWith(k))).find((s) => s !== undefined) ?? steps[0]!;
    const out: Violation[] = [];
    next.run(st, out, {});
    if (out.length) return out.map((v) => `${v} (completion)`);
  }
}

/** Runs one trace by its steps' names (each must be enabled), then the end checks. */
export function replay<S>(m: Model<S>, path: readonly string[]): Violation[] {
  const st = m.initial();
  for (const name of path) {
    const step = m.enabled(st).find((s) => s.name === name);
    if (!step) throw new Error(`replay: "${name}" is not enabled (enabled: ${m.enabled(st).map((s) => s.name).join(" | ")})`);
    const out: Violation[] = [];
    step.run(st, out, {});
    if (out.length) return out;
  }
  return m.finish(st);
}
