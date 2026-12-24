// Cloudflare's own counts lag by minutes, and one read may be below the one before. A count is settled once it no longer
// moves: `same` reads in a row that are equal. R29's driver took a count that went down for one that had settled.

export type SettledCount<T> = { settled: boolean; last: T | null; highest: number; reads: number[] };

/**
 * Reads until the count stops moving, or `atMost` reads. A read that gives null (the API said nothing) is no read. What a
 * budget is held against is `highest`: a count that went down was not un-written.
 */
export async function settledCount<T>(read: () => Promise<T | null>, of: (x: T) => number, wait: () => Promise<void>, { same = 3, atMost = 15 } = {}): Promise<SettledCount<T>> {
  const reads: number[] = [];
  let last: T | null = null;
  for (let i = 0; i < atMost; i++) {
    if (i) await wait();
    const x = await read();
    if (x === null) continue;
    last = x;
    reads.push(of(x));
    // Zero is what the API answers before it has anything.
    if (reads.length >= same && reads.at(-1)! > 0 && reads.slice(-same).every((n) => n === reads.at(-1))) return { settled: true, last, highest: Math.max(...reads), reads };
  }
  return { settled: false, last, highest: Math.max(0, ...reads), reads };
}
