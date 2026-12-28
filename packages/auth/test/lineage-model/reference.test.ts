/**
 * The checker this model shares with #235's (`../commands-model/checker.ts`) and the simplest one there is
 * (`../commands-model/reference.ts`) answer the same on it, at small bounds. The reference completes from the whole
 * state, so the resets of `finisher` are held to that. Both count states by the model's canonical form, which is held to
 * the states as they are, every one of them.
 */
import { describe, expect, it } from "vitest";
import { same, seeds } from "../commands-model/reference.ts";
import { lineageModel, type ModelOptions, type Seed as LineageSeed, type State } from "./model.ts";

const JOBS = {
  "a restore": { script: ["U+"], restore: "moves", sends: 1, batch: 1 },
  "a rebuild": { script: ["U+", "U-"], rebuild: true, sends: 1, batch: 2, inflight: 1 },
  "sources not recorded, a restore": { script: ["V+"], preSources: true, restore: "moves", sends: 1, batch: 2, inflight: 1 },
  "a rebuild, an app-shard restore": { script: ["U+"], rebuild: true, appRestore: true, sends: 1, batch: 1, inflight: 1 },
  "an unreadable generation": { script: ["U+"], unreadable: true, sends: 1, batch: 1, inflight: 1 },
} satisfies Record<string, ModelOptions>;

/**
 * A restore that the generation misses, of a Shard that sent an update of U after its bookmark, with the generation still
 * to become unreadable: only then does S mint an epoch and T learn that U went back. So a completion may not forget that
 * the generation is unreadable. It starts there: from the beginning, that state is tens of thousands of states in.
 */
const STUCK: ModelOptions = { script: ["U+", "U~"], restore: "stuck", unreadable: true, sends: 2, batch: 2 };
const stuck = (seed: LineageSeed, whole: boolean) => {
  const m = lineageModel({ ...STUCK, whole }, seed);
  const without = lineageModel(STUCK);
  return {
    ...m,
    initial: () => {
      const s = without.initial();
      for (const name of ["w U+", "send", "deliver", "ack", "pass", "deliver", "ack", "bookmark", "w U~", "send", "deliver", "ack", "apply U"]) {
        const step = without.enabled(s).find((x) => x.name.split(/ \d/)[0] === name);
        if (!step) throw new Error(`no step ${name} among ${without.enabled(s).map((x) => x.name).join(", ")}`);
        step.run(s, [], {});
      }
      return s;
    },
  };
};

same("the outbox lineage (#396)", Object.fromEntries(Object.entries(JOBS).map(([name, o]) => [name, (seed: LineageSeed, whole: boolean) => lineageModel({ ...o, whole }, seed)]).concat([["a restore the generation misses, or cannot be read after", stuck]])), seeds<LineageSeed>({
  noEpochInMark: true, noReconcile: true, noUverReset: true, noCas: true, anyEpoch: true, noChain: true, noNullSweep: true, noAuditEpoch: true, noAnnounce: true, nullKeyTrusted: true,
  auditTrustsFirst: true, noUnknownLineage: true,
}));

describe("the canonical form", () => {
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  /** Steps and violations name the epochs themselves. */
  const unnumbered = (v: string[]): string[] => v.map((x) => x.replace(/\d+/g, "#"));

  /** The epochs and the markers of a state, each with what its form has there; throws where the two differ in anything else. */
  function renamed(was: unknown, is: unknown, key: string, epochs: Map<number, number>, markers: Map<number, number>): void {
    if (typeof was === "object" && was !== null) {
      if (Object.keys(is as object).join() !== Object.keys(was).join()) throw new Error(`${key} has other fields`);
      for (const [k, v] of Object.entries(was)) {
        // A marker's `pseq` is its number below zero.
        const marker = k === "pseq" && (was as { marker?: number | null }).marker != null;
        renamed(marker ? -(v as number) : v, marker ? -(is as { pseq: number }).pseq : (is as Record<string, unknown>)[k], marker ? "marker" : k, epochs, markers);
      }
      return;
    }
    const names = ["epoch", "after", "clock"].includes(key) ? epochs : ["marker", "nextMarker"].includes(key) ? markers : null;
    const want = !names || typeof was !== "number" || was === -1 ? was : (names.get(was) ?? is);
    if (is !== want) throw new Error(`${key}: ${String(was)} is ${String(is)}, not ${String(want)}`);
    if (names && typeof was === "number" && was !== -1) names.set(was, is as number);
  }

  for (const [name, o] of Object.entries<ModelOptions>(JOBS)) it(`${name}: it renames epochs and markers in their order and nothing else, and no rule tells apart two states that share it`, () => {
    const m = lineageModel(o);
    const form = (s: State): string => {
      const x = copy(s);
      m.canonical!(x);
      const names: [Map<number, number>, Map<number, number>] = [new Map(), new Map()];
      renamed(s, x, "state", ...names);
      for (const n of names) {
        const to = [...n].sort(([a], [b]) => a - b).map(([, v]) => v);
        if (to.some((v, i) => i > 0 && v <= to[i - 1]!)) throw new Error(`out of order: ${JSON.stringify([...n])}`);
      }
      return JSON.stringify(x);
    };
    const start = m.initial();
    const met = new Set([JSON.stringify(start)]);
    const queue = [start];
    /** What the first state met of each form does: how it ends, and what each step raises and leads to. */
    const does = new Map<string, string>();
    for (const s of queue) {
      const steps = m.enabled(s).map((step) => {
        const x = copy(s);
        const out: string[] = [];
        step.run(x, out, {});
        const key = JSON.stringify(x);
        if (!met.has(key)) {
          met.add(key);
          queue.push(x);
        }
        return [...unnumbered([step.name, ...out]), form(x)];
      });
      const mine = JSON.stringify([unnumbered(m.finish(copy(s))), steps]);
      const k = form(s);
      if (does.has(k) && does.get(k) !== mine) expect(mine).toBe(does.get(k));
      does.set(k, mine);
    }
    expect(met.size).toBeGreaterThan(does.size);
  }, 60_000);
});
