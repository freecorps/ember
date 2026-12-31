// When the signed URLs that clients hold end (#1155). `getUrl` and `ctx.blobs.url` sign for about an hour, and nothing changes when one ends, so
// nobody would be told. The read set of a query says when it needs others (`SignedRead`, server files.ts); the shard keeps that for each value
// (`QueryEntry.urls`) and for each socket, and its alarm runs those queries again in time (`Shard.signAgain`).
//
// A socket's times are in its attachment, so they survive a hibernation at no row, and the stored alarm wakes the shard. A socket that holds no
// signed URL has none, and then there is no alarm either. A runtime that does not know the field leaves it as it is.

import type { ReadSet } from "@freecorps/ember-server";

/**
 * Of a value, or of all that one socket holds, in ms: `[at, early, due]`, each the least of its URLs' (`SignedRead`). None was signed before
 * `at`; at `due` the first needs another, and from `early` on it gets one with those of others.
 */
export type UrlTimes = readonly [at: number, early: number, due: number];
/** Of a value of which nothing is known: another is due now. */
export const UNKNOWN: UrlTimes = [0, 0, 0];

export const leastOf = (a: UrlTimes | undefined, b: UrlTimes | undefined): UrlTimes | undefined =>
  a && b ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])] : (a ?? b);

/** The times of what a query that read this gave. Undefined: no signed URL. */
export function urlTimesOf(readSet: ReadSet): UrlTimes | undefined {
  let t: UrlTimes | undefined;
  for (const { signed: s } of readSet) if (s && !Number.isNaN(s.due)) t = leastOf(t, [s.at, s.early, s.due]);
  return t;
}

/** Whether a value of the times `held`, from the same data, has the very URLs of one with this read set: each window had begun when it was signed. */
export const sameUrls = (readSet: ReadSet, held: UrlTimes): boolean => readSet.every((e) => !e.signed || e.signed.from <= held[0]);

/** Since when the newest signed URL of a value could be given: whoever was allowed the value at that time could have it. 0: it has none. */
export function signedFrom(readSet: ReadSet | null): number {
  let from = 0;
  for (const { signed } of readSet ?? []) if (signed && signed.from > from) from = signed.from;
  return from;
}

/** The times of each socket that holds a signed URL. */
export class SocketUrls {
  private readonly of = new Map<string, UrlTimes>();
  /** How many sockets there are for each `due`: few different ones, as URLs end with their window. */
  private readonly dues = new Map<number, number>();

  get(sid: string): UrlTimes | undefined {
    return this.of.get(sid);
  }

  set(sid: string, t: UrlTimes | undefined): void {
    const was = this.of.get(sid);
    if (was) {
      const left = this.dues.get(was[2])! - 1;
      if (left) this.dues.set(was[2], left);
      else this.dues.delete(was[2]);
      this.of.delete(sid);
    }
    if (!t) return;
    this.of.set(sid, t);
    this.dues.set(t[2], (this.dues.get(t[2]) ?? 0) + 1);
  }

  /** When the first of them needs another value. Null: none has a signed URL. */
  due(): number | null {
    let at: number | null = null;
    for (const t of this.dues.keys()) if (at === null || t < at) at = t;
    return at;
  }

  /** The sockets that get another value at `now`, since one of them has to. */
  early(now: number): string[] {
    return [...this.of].filter(([, t]) => t[1] <= now).map(([sid]) => sid);
  }
}
