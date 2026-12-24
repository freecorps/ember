// How a projection's rows get from an index bucket to `global:main` (docs/design/projections.md §2.1, #249 slice B4), as functions of
// plain values. The SQL around them is projection-state.ts (the bucket) and projection-target.ts (`global:main`). The model of
// packages/runtime/test/projection-model runs these functions themselves, so this file imports nothing.
//
// `global:main` asks, one request at a time for each bucket and projection, and the bucket answers with rows as they are then. What
// changed is in the bucket's feed: the names of shards, without a value. A token says how far `global:main` came. Every answer that
// shows a row, or that there is none, has another one: a bucket that was set back since does not know it.

/** The most rows of an answer, and names of a question. */
export const HOP_PAGE = 100;
/** The most entries of a feed. With more, starting over costs `global:main` less. */
export const HOP_FEED_MAX = 10_000;

// ---- the bucket

/**
 * What the bucket keeps of its reader. `token`: that of its last answer that showed anything; the entries that it was about are
 * `out` until a request names it. `before`: the one that this answer was asked with. `seen`: a request named `token` or `before`.
 */
export type HopFeed = { token: string; before: string | null; seen: boolean };

/**
 * What a request tells the bucket. `last`: everything up to its last answer was applied. `before`: that answer was not, and its
 * entries go out again. `unknown`: they have no past in common (the first request, a restore, data that was lost, a feed that
 * grew too long), and the reader has to compare everything.
 */
export const heardOf = (feed: HopFeed | undefined, token: string | null): "last" | "before" | "unknown" =>
  !feed || token === null ? "unknown" : token === feed.token ? "last" : token === feed.before ? "before" : "unknown";

/** The feed after a request that named `token`, before its answer. */
export const feedAfter = (feed: HopFeed | undefined, token: string | null, fresh: () => string): HopFeed =>
  heardOf(feed, token) === "unknown" ? { token: fresh(), before: null, seen: false } : token === feed!.token ? { ...feed!, seen: true } : { token: token!, before: null, seen: true };

/** The feed after an answer that shows something. */
export const feedAnswered = (feed: HopFeed, fresh: () => string): HopFeed => ({ token: fresh(), before: feed.token, seen: true });

/** Whether `global:main` has to be told that there is something: until it has named the token of the last entry. */
export const feedOwes = (feed: HopFeed | undefined, entries: boolean): boolean => !!feed && (entries || !feed.seen);

// ---- `global:main`

/**
 * What `global:main` keeps for a bucket and a projection, saved with the rows of each answer.
 *
 * `start`: it has no token. `check`: under a new token, what the table has of this bucket is compared, by name, after `at`.
 * `fill`: what the bucket has is read, by name, after `at`. `follow`: the feed. `rows`: how many of the table's are of this
 * bucket. `short`: some of the bucket's are left out, since the table was full.
 */
export type HopLane = { token: string | null; step: "start" | "check" | "fill" | "follow"; at: string; rows: number; short: boolean };

export const NO_LANE: HopLane = { token: null, step: "start", at: "", rows: 0, short: false };

/** A request. `names`: those shards' rows. `fill`: the next rows by name. `follow`: the feed's next entries. */
export type HopAsk = { token: string | null } & ({ names: readonly string[] } | { fill: string } | { follow: true });

/** An answer. `gone`: of the shards asked for, or in the feed, those without a row for this reader. `next`: where a `fill` goes on (null: it is at its end). */
export type HopAnswer<R> = { token: string } & ({ over: true } | { rows: readonly R[]; gone: readonly string[]; next: string | null });

/** The next request of a lane. `own`: the table's next shards of this bucket after `at`, up to a page. */
export function askOf(lane: HopLane, own: () => readonly string[]): HopAsk {
  const { token } = lane;
  return lane.step === "check" ? { token, names: own() } : lane.step === "fill" ? { token, fill: lane.at } : { token, follow: true };
}

/**
 * Gives the table the rows of an answer, in their order, and returns those that did not fit. One that is there can always change, and
 * `gone` goes first. `room`: how many new ones fit then. `put`: whether the table took the row. One that it cannot take is
 * in it no more, and has no room.
 */
export function admit<R>(rows: readonly R[], has: (row: R) => boolean, room: number, put: (row: R) => boolean): R[] {
  const refused: R[] = [];
  for (const row of rows) {
    const had = has(row);
    if (!had && room <= 0) refused.push(row);
    else if (put(row) !== had) room += had ? 1 : -1;
  }
  return refused;
}

/**
 * The lane after an answer was applied, in the same transaction. `rows`: the table's of this bucket now. `refused`: rows of the
 * answer that did not fit. `full`: the table has no room left. `page`: the names of a `check` when there are more. `aside`: the
 * names were not those of the lane's own step.
 */
export function laneAfter(lane: HopLane, ask: HopAsk, a: HopAnswer<unknown>, now: { rows: number; refused: boolean; full: boolean; page: number; aside?: boolean }): HopLane {
  const { rows } = now;
  if ("over" in a) return { token: a.token, step: rows ? "check" : "fill", at: "", rows, short: false };
  const next = { ...lane, token: a.token, rows, short: lane.short || now.refused };
  if (now.aside) return next;
  if ("names" in ask) return ask.names.length < now.page ? { ...next, step: "fill", at: "" } : { ...next, at: ask.names.at(-1)! };
  if ("follow" in ask) return { ...next, step: "follow", at: "" };
  // A table that is full takes none of the rows that come after these.
  if (a.next !== null && !now.full) return { ...next, at: a.next };
  return { ...next, step: "follow", at: "", short: next.short || a.next !== null };
}

/** Whether a lane asks again at once after this answer: it has something to confirm, or a step to go on with. */
export const goesOn = (lane: HopLane, ask: HopAsk, a: HopAnswer<unknown>): boolean => lane.step !== "follow" || !("follow" in ask) || (!("over" in a) && a.rows.length + a.gone.length > 0);

/** There is room again: what was left out is read once more. */
export const refill = (lane: HopLane): HopLane => ({ ...lane, step: "fill", at: "", short: false });
