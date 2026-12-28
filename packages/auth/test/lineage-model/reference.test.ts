/**
 * The checker this model shares with #235's (`../commands-model/checker.ts`) and the simplest one there is
 * (`../commands-model/reference.ts`) answer the same on it, at small bounds.
 */
import { same, seeds } from "../commands-model/reference.ts";
import { lineageModel, type Seed as LineageSeed } from "./model.ts";

same("the outbox lineage (#396)", {
  "a restore": (seed: LineageSeed) => lineageModel({ script: ["U+"], restore: "moves", sends: 1, batch: 1 }, seed),
  "a rebuild": (seed: LineageSeed) => lineageModel({ script: ["U+", "U-"], rebuild: true, sends: 1, batch: 2, inflight: 1 }, seed),
  "sources not recorded, a restore": (seed: LineageSeed) => lineageModel({ script: ["V+"], preSources: true, restore: "moves", sends: 1, batch: 2, inflight: 1 }, seed),
}, seeds<LineageSeed>({
  noEpochInMark: true, noReconcile: true, noUverReset: true, noCas: true, anyEpoch: true, noChain: true, noNullSweep: true, noAuditEpoch: true, noAnnounce: true, nullKeyTrusted: true,
  auditTrustsFirst: true, noUnknownLineage: true,
}));
