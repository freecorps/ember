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
  /** The build that the bucket has an answer for: a value, "no row", or that `map` fails (0: it is still to be sent). */
  done: number;
  /** Dirty: when `map` runs next (null: clean). */
  due: number | null;
  /** Runs and calls that failed since the last one that did not. */
  attempts: number;
  error: string | null;
  /** The bucket was told that `map` fails. */
  failing: boolean;
};

/** A shard that never had the projection. */
export const NO_PROJECTION: ProjectionState = { build: -1, version: 0, nonce: "", held: null, done: 0, due: null, attempts: 0, error: null, failing: false };

/** What the running version says: the projection's build in the env (0: the buckets were not told of it) and its `version`. */
export type ProjectionNow = { build: number; version: number };

/**
 * What a call says. `value`: the shard's row. `none`: every table of `from` is empty, and an empty shard has no row, so that
 * a tenant whose rows were deleted is in no list. `failing`: `map` throws; the value that the bucket has stays.
 */
export type ProjectionSays = "value" | "none" | "failing";

/** A call on its way. `was`: the nonce that it replaces in the bucket. `v`: the shard's version that `map` saw. */
export type ProjectionStamp = ProjectionNow & { nonce: string; was: string | null; v: number };

/** `held`: another nonce than `was` is there, `nonce`; the bucket's own when it has no row. `behind`: a newer value of the same nonce is, or another one of the same version. `old`: the projection was removed since that build. */
export type ProjectionReply = { ok: true } | { ok: false; why: "held"; nonce: string } | { ok: false; why: "behind" | "old" };

// ---- the source shard

/**
 * At every boot: the state under `now`, or null when it is the state's already. Under another build or `version`, also a
 * lower one, the value is sent again, and what is still on its way from before cannot replace it. `empty`: no table of
 * `from` has a row. Such a shard has nothing to send, unless the bucket may have a row of it.
 */
export function adopt(s: ProjectionState, now: ProjectionNow, nonce: () => string, at: number, empty: boolean): ProjectionState | null {
  if (s.build === now.build && s.version === now.version) return null;
  const nothing = empty && s.held === null && s.due === null;
  return { ...s, ...now, nonce: nonce(), done: nothing ? now.build : 0, due: nothing ? null : at, attempts: 0, error: null, failing: false };
}

/**
 * The history broke (a restore, a table rewritten): nothing that was sent before counts, whatever the shard remembers of it.
 * Without a state too: a shard that was restored to before it had the projection may have a row in the bucket.
 */
export function broken(s: ProjectionState | undefined, now: ProjectionNow, nonce: () => string, at: number): ProjectionState {
  return { ...(s ?? NO_PROJECTION), ...now, nonce: nonce(), done: 0, due: at, attempts: 0, error: null, failing: false };
}

/** In a commit that touched a table of `from`. The window ends at `end` and does not move, so later commits write nothing (null). */
export function touch(s: ProjectionState, end: number): ProjectionState | null {
  return s.due === null ? { ...s, due: end } : null;
}

export function stampOf(s: ProjectionState, v: number): ProjectionStamp {
  return { build: s.build, version: s.version, nonce: s.nonce, was: s.held, v };
}

/**
 * Whether a call that was `held` can go out again as it is, with the nonce that the answer names. A value from before a commit
 * cannot: the tenant may have been deleted since, and its row with it. That a shard is empty, or fails, holds no data.
 */
export const stands = (says: ProjectionSays, touched: boolean): boolean => says !== "value" || !touched;

/**
 * The bucket's answer. `again`: the end of the next window, when a commit touched `from` since `map` ran; else null. After
 * `held` the same call goes out once more if it `stands`, and else `map` runs again at once. Under another nonce: the bucket
 * may have been told to forget the shard, and what was sent before that must not pass for a repeat.
 */
export function answered(s: ProjectionState, sent: ProjectionStamp, says: ProjectionSays, r: Exclude<ProjectionReply, { why: "old" }>, again: number | null, nonce: () => string, at: number): ProjectionState {
  if (r.ok && says === "failing") return { ...s, held: sent.nonce, done: sent.build, failing: true };
  // Without a row there is nothing that a later build would have to replace.
  if (r.ok) return { ...s, held: says === "none" ? null : sent.nonce, done: sent.build, due: again, attempts: 0, error: null, failing: false };
  if (r.why === "held") return { ...s, nonce: nonce(), held: r.nonce, done: 0, failing: false };
  // A newer value of a stretch that is this shard's, or another one: writes were lost and nobody noticed.
  return { ...s, held: sent.nonce, nonce: nonce(), done: 0, due: at, failing: false };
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

/** A run or a call failed: the `attempts`th in a row. */
export function failed(s: ProjectionState, error: string, attempts: number, next: number): ProjectionState {
  return { ...s, attempts, error, due: next };
}

/** From this failure in a row on, `map` is tried about once a minute (the runtime's backoff). */
export const PROJECTION_SLOW = 7;

/**
 * After a failed `map`: whether the bucket is told. At the first failure when it has no answer for this build, or no row,
 * since a reader would take that for a shard without rows; else once the tries are slow, since most failures are over by
 * then. It is said again at each slow try: a bucket that was told to forget the shard does not know it, nor one that took a value
 * whose answer was lost. In one that knows, that writes nothing, or, when the shard had a commit since, its new version (3 rows
 * billed, at most once a minute): with that the bucket refuses a value from before the commit.
 */
export const tells = (s: ProjectionState): boolean => s.attempts >= PROJECTION_SLOW || (!s.failing && (s.held === null || s.done === 0));

// ---- the bucket

/** What the bucket holds of a shard. `same`: the call says what it holds. `failing`: the last it heard is that `map` fails. */
export type ProjectionHeld = { nonce: string; v: number; same: boolean; failing: boolean };

/**
 * What the bucket does with a call, given what it holds of that shard: `take` it, or answer. A repeat writes nothing. Another
 * value at the same version means that the shard lost writes and has made others since. But after a failure `map` can work at
 * the same version. The other way round it is `behind`, since a late call looks the same: the shard says it again under
 * another nonce. `own`: the bucket's own nonce, another one after it lost its data. It stands for a shard without a row, so a call is only taken by a bucket that the shard has heard of since: a late call, also a shard's first
 * one, cannot bring back a row that was deleted.
 */
export function judge(row: ProjectionHeld | undefined, m: Pick<ProjectionStamp, "nonce" | "was" | "v"> & { says: ProjectionSays }, own: string): "take" | ProjectionReply {
  if (row && row.nonce === m.nonce) {
    if (m.v > row.v) return "take";
    if (m.v < row.v) return { ok: false, why: "behind" };
    if (row.same) return { ok: true };
    return row.failing && m.says !== "failing" ? "take" : { ok: false, why: "behind" };
  }
  const nonce = row?.nonce ?? own;
  return nonce === m.was ? "take" : { ok: false, why: "held", nonce };
}

/** What the bucket knows of a projection, as of an index (gidx.ts): `ready` is the last build of which every shard is known to be done. */
export type ProjectionHeard = { build: number; ready: number; since: number; shed: number };

/** Whether a row of an earlier build than the last one that every shard is done with: its shard is gone. */
export const isVoid = (row: { build: number }, heard: Pick<ProjectionHeard, "ready">): boolean => row.build < heard.ready;

/**
 * Whether every shard's row is there for a reader of `asked`. `others`: of a shard that counts, the bucket has a value of
 * another `version` (it ran other code, or still does: a rollback, a deploy in steps), or none since its `map` fails.
 */
export function isComplete(heard: ProjectionHeard, asked: { build: number }, others: boolean, at: number): boolean {
  return heard.shed <= at && asked.build > 0 && asked.build >= heard.since && heard.ready >= asked.build && !others;
}
