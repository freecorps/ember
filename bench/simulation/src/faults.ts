// Bugs planted in the code under test, one at a time. Each one has to be found, or the simulation proves nothing by finding none:
// `bun run sim --faults` looks for the first seed that finds each. A new protocol brings its own.
import type { Planted } from "./build.ts";

export interface Fault {
  /** What is broken. */
  what: string;
  symptom: RegExp;
  planted?: Planted[];
  /** In the platform instead. */
  noOutputGate?: boolean;
}

const shard = "runtime/src/shard.ts";

export const FAULTS: Record<string, Fault> = {
  "batch-dedup": {
    symptom: /ran twice/,
    what: "two requests with the same id both run in one group commit",
    planted: [{ file: shard, was: "firstByKey.set(k, i);", is: "" }],
  },
  "no-dedup": {
    symptom: /ran twice/,
    what: "a mutation that comes again runs again",
    planted: [{ file: shard, was: "private dedupLookup(identity: string, clientId: string, mid: string): string | null {", is: "private dedupLookup(identity: string, clientId: string, mid: string): string | null {\n    if (Date.now() > 0) return null;" }],
  },
  "missed-publish": {
    symptom: /never came to/,
    what: "subscriptions hear of a commit's first change only",
    planted: [{ file: shard, was: "this.publish(this.version, changes, mids);", is: "this.publish(this.version, changes.slice(0, 1), mids);" }],
  },
  "stale-resume": {
    symptom: /never came to/,
    what: "a client that comes back is told that nothing changed, whatever did",
    planted: [{ file: shard, was: "const unchanged = changes !== null && !this.engine.matches(readSet, changes);", is: "const unchanged = changes !== null;" }],
  },
  "lost-alarm": {
    symptom: /never ran/,
    what: "a commit that schedules a job sets no alarm for it",
    planted: [{ file: shard, was: "if (jobs.length + cancelled.length > 0 || files ||", is: "if (files ||" }],
  },
  "lost-outcome": {
    symptom: /ran twice/,
    what: "an outcome that nobody acknowledged goes with its slot of the change log",
    planted: [{ file: shard, was: "if (e && e[4] !== 1) this.spill(e, now);", is: "" }],
  },
  "log-gap": {
    symptom: /never came to/,
    what: "a resume from before the change log's start is answered from what the log still has",
    planted: [
      { file: shard, was: "if (this.version - version > ringSize(this.cfg)) return null;", is: "" },
      { file: shard, was: "if (rows.length !== this.version - version) return null;", is: "" },
    ],
  },
  "no-output-gate": {
    symptom: /never ran|receipt is lost|no serial order|is lost/,
    what: "an answer leaves before its writes are durable",
    noOutputGate: true,
  },
};
