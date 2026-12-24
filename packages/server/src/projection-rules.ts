// What a projection's two sides decide (docs/design/projections.md §2, #249), as functions of plain values. The SQL around
// them is projection-state.ts. The model of packages/runtime/test/projection-model runs these functions themselves, so this
// file imports nothing.

/** A source shard's state of one projection. */
export type ProjectionState = {
  /** The env's build and the code's `version` that `nonce` stands for. */
  build: number;
  version: number;
  /**
   * Names one stretch of the shard's history under one build: within it a higher version of the shard is a newer value. A
   * restore, a new build and a rollback each start another.
   */
  nonce: string;
  /** What the bucket is thought to hold of this shard: a row's nonce, or the bucket's own (`judge`). Null: the shard never had an answer. */
  held: string | null;
  /** The build whose value the bucket has (0: it is still to be sent). */
  done: number;
  /** Dirty: when `map` runs next (null: clean). */
  due: number | null;
  /** Runs and calls that failed since the last one that did not. */
  attempts: number;
  error: string | null;
};

/** A shard that never had the projection. */
export const NO_PROJECTION: ProjectionState = { build: -1, version: 0, nonce: "", held: null, done: 0, due: null, attempts: 0, error: null };

/** What the running version says: the projection's build in the env (0: the buckets were not told of it) and its `version`. */
export type ProjectionNow = { build: number; version: number };

/** A value on its way. `was`: the nonce that it replaces in the bucket. `v`: the shard's version that `map` saw. */
export type ProjectionStamp = ProjectionNow & { nonce: string; was: string | null; v: number };

/** `held`: another nonce than `was` is there, `nonce`; the bucket's own when it has no row. `behind`: a newer value of the same nonce is, or another one of the same version. `old`: the projection was removed since that build. */
export type ProjectionReply = { ok: true } | { ok: false; why: "held"; nonce: string } | { ok: false; why: "behind" | "old" };

// ---- the source shard

/**
 * At every boot: the state under `now`, or null when it is the state's already. Under another build or `version`, also a
 * lower one, the value is sent again, and what is still on its way from before cannot replace it. `empty`: no table of
 * `from` has a row. Such a shard has nothing to send, unless it had once.
 */
export function adopt(s: ProjectionState, now: ProjectionNow, nonce: () => string, at: number, empty: boolean): ProjectionState | null {
  if (s.build === now.build && s.version === now.version) return null;
  const nothing = empty && s.held === null && s.due === null;
  return { ...s, ...now, nonce: nonce(), done: nothing ? now.build : 0, due: nothing ? null : at, attempts: 0, error: null };
}

/** The history broke (a restore, writes that were lost): nothing that was sent before counts, whatever the shard remembers of it. */
export function broken(s: ProjectionState, now: ProjectionNow, nonce: () => string, at: number): ProjectionState {
  return { ...s, ...now, nonce: nonce(), done: 0, due: at, attempts: 0, error: null };
}

/** In a commit that touched a table of `from`. The window ends at `end` and does not move, so later commits write nothing (null). */
export function touch(s: ProjectionState, end: number): ProjectionState | null {
  return s.due === null ? { ...s, due: end } : null;
}

export function stampOf(s: ProjectionState, v: number): ProjectionStamp {
  return { build: s.build, version: s.version, nonce: s.nonce, was: s.held, v };
}

/** The bucket's answer. `again`: the end of the next window, when a commit touched `from` since `map` ran; else null. */
export function answered(s: ProjectionState, sent: ProjectionStamp, r: Exclude<ProjectionReply, { why: "old" }>, again: number | null, nonce: () => string, at: number): ProjectionState {
  if (r.ok) return { ...s, held: sent.nonce, done: sent.build, due: again, attempts: 0, error: null };
  if (r.why === "held") return { ...s, held: r.nonce, due: at };
  // A newer value of a stretch that is this shard's, or another one: writes were lost and nobody noticed.
  return { ...s, held: sent.nonce, nonce: nonce(), done: 0, due: at };
}

/** How late a boot may find a mark and still take it for one that nobody has tried: an alarm is about as exact. */
export const PROJECTION_LATE_MS = 1_000;

/**
 * Before the first run since a boot: whether an earlier one may have ended the isolate. It is then counted as a failure
 * before `map` runs again, and this has to be on disk first.
 */
export function suspect(s: ProjectionState, at: number): boolean {
  return s.due !== null && (s.attempts > 0 || at - s.due > PROJECTION_LATE_MS);
}

export function failed(s: ProjectionState, error: string, attempts: number, next: number): ProjectionState {
  return { ...s, attempts, error, due: next };
}

// ---- the bucket

/**
 * What the bucket does with a value, given the nonce and version it holds of that shard: `take` it, or answer. A repeat
 * writes nothing. `same`: whether the row has the call's value. Another one at the same version means that the shard lost
 * writes and has made others since. `own`: the bucket's own nonce, another one after it lost its data. It stands for a shard
 * without a row, so a value is only taken by a bucket that the shard has heard of since: a late call, also a shard's first
 * one, cannot bring back a row that was deleted.
 */
export function judge(row: { nonce: string; v: number; same: boolean } | undefined, m: Pick<ProjectionStamp, "nonce" | "was" | "v">, own: string): "take" | ProjectionReply {
  if (row && row.nonce === m.nonce) return m.v > row.v ? "take" : m.v === row.v && row.same ? { ok: true } : { ok: false, why: "behind" };
  const nonce = row?.nonce ?? own;
  return nonce === m.was ? "take" : { ok: false, why: "held", nonce };
}

/** What the bucket knows of a projection, as of an index (gidx.ts): `ready` is the last build of which every shard is known to be done. */
export type ProjectionHeard = { build: number; ready: number; since: number; shed: number };

/** Whether a row of an earlier build than the last one that every shard is done with: its shard is gone. */
export const isVoid = (row: { build: number }, heard: Pick<ProjectionHeard, "ready">): boolean => row.build < heard.ready;

/**
 * Whether every shard's row is there for a reader of `asked`. `others`: a row that counts is of another `version`: its shard
 * has run other code since, or still does (a rollback, a deploy in steps).
 */
export function isComplete(heard: ProjectionHeard, asked: { build: number }, others: boolean, at: number): boolean {
  return heard.shed <= at && asked.build > 0 && asked.build >= heard.since && heard.ready >= asked.build && !others;
}
