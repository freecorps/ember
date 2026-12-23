// What an object that is no app shard reports after a transaction of it was saved halfway and it went on
// (`savedHalfway` in `GET auth/status`, `shards/migration` and `shards/buckets`; docs/design/partial-writes.md §4, #493).

/** When the first and the last were found (ms), and how many. */
export interface SavedHalfway {
  first: number;
  last: number;
  times: number;
}

export const isSavedHalfway = (v: unknown): v is SavedHalfway => typeof v === "object" && v !== null && ["first", "last", "times"].every((k) => Number.isSafeInteger((v as Record<string, unknown>)[k]));

export const halfwayLine = (who: string, h: SavedHalfway): string =>
  `HALF SAVED  a transaction of ${who} was saved halfway (found ${new Date(h.last).toISOString()}${h.times > 1 ? `, ${h.times} times since ${new Date(h.first).toISOString()}` : ""}): its data may be inconsistent`;
