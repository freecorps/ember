/**
 * #396's model jobs (`model.ts`), shared by the test files here, each file a CI job's worth (under a minute on the dev
 * laptop; vitest runs the files in parallel). Scripts are short on purpose: every fault multiplies the interleavings.
 */
import type { ModelOptions } from "./model.ts";

const W3 = ["U+", "U~", "U-"];
const W2 = ["U+", "U-"];

export const JOBS = {
  /** A restore whose generation moves: Opus's counterexample lives here (with B1's rule). */
  restore: { script: W3, restore: "moves", sends: 2, batch: 2 },
  /** Ember's own restore (#217 c7): the generation misses it, the finish step mints and announces to every app shard. */
  c7: { script: W3, restore: "c7", sends: 2, batch: 2 },
  /** A restore the generation misses, outside Ember: no row is lost (I-drop) and the epoch never goes back (I-mono). */
  stuck: { script: W3, restore: "stuck", sends: 2, batch: 2, final: false, quiescent: false },
  /** The same, I-final checked: the residual (a reconcile read in the erased window, applied after the restore). */
  stuckFinal: { script: W3, restore: "stuck", sends: 2, batch: 2, quiescent: false },
  /** The same, I-quiescent checked: the residual (erased rows stay until the next row to the app shard). */
  stuckQuiescent: { script: W3, restore: "stuck", sends: 2, batch: 2 },
  rebuild: { script: W3, rebuild: true, sends: 2, batch: 2 },
  restoreAndRebuild: { script: W2, restore: "moves", rebuild: true, sends: 2, batch: 2 },
  /** An Auth shard from before #396 upgraded anywhere (its old instance's deliveries in flight), restored after. */
  legacy: { script: W2, legacy: true, restore: "moves", sends: 2, batch: 2 },
  /** Users applied before sources were recorded (U from S, X from another Auth shard), then a restore of S to before U. */
  preSources: { script: ["U~", "U-"], preSources: true, restore: "moves", sends: 2, batch: 2 },
  /** The same, S restored to before U and writing a new user V: its row lands on T's mark, which has no key (re-check). */
  preSourcesNew: { script: ["V+"], preSources: true, restore: "moves", sends: 2, batch: 2 },
  /** The same, with an app-shard restore to that mark (no epoch) and its audit (re-check, residual 2). */
  preSourcesAppRestore: { script: ["V+"], preSources: true, restore: "moves", appRestore: true, sends: 1, batch: 2, inflight: 1 },
  generationMoves: { script: W2, genMove: true, sends: 2, batch: 2 },
  unreadable: { script: W2, unreadable: true, sends: 2, batch: 2 },
  /** An app-shard restore and its audit, the Auth shard's numbering restarted (a rebuild) in between: M1. */
  appRestore: { script: ["U+", "V+"], rebuild: true, appRestore: true, sends: 2, batch: 2, inflight: 1 },
  /** An app-shard restore, its audit answered, then the Auth shard restored to before it: the residual. */
  doubleRestore: { script: ["U+"], restore: "moves", appRestore: true, sends: 2, batch: 2 },
} satisfies Record<string, ModelOptions>;
