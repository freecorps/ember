// Where `ember import convex <snapshot.zip>` sent each document (#813): a local file beside its state file. A `route` that
// changed between two runs would leave a document in two shards, and nothing else knows the first one.
//
// JSON Lines, only ever appended to, each entry on disk before the requests it speaks of. So a stop in the middle of an
// append leaves an entry without its end, of documents that were not sent: `open` cuts it off.
//   { t, l, n?, p }  the documents of table `t` from its line `l` on, as places: a number, or [number, how many in a row].
//                    `n`: places not named before, numbered in order from 1 (0: nowhere)
//   { t, done, but } the documents of `t` that had other shards are in their first one alone now, except those of the lines `but`

import { closeSync, createReadStream, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";

/** The shard a document goes to (null: none now), then the others that may still have it. */
export type Place = readonly [to: string | null, ...others: string[]];
export const NOWHERE: Place = [null];

type Entry = { t: string; l: number; n?: Place[]; p: Array<number | [place: number, count: number]> } | { t: string; done: true; but: number[] };
type Span = { from: number; to: number; at: number; size: number };

const MAX_LINES = 5000;

export class SentRecord {
  private readonly spans = new Map<string, Span[]>();
  private readonly places: Place[] = [NOWHERE];
  private readonly numbers = new Map<string, number>([[JSON.stringify(NOWHERE), 0]]);
  private readonly done = new Map<string, Set<number>>();
  private size = 0;
  private waiting: { table: string; from: number; lines: number; runs: Array<[number, number]>; news: Place[] } | null = null;

  private readonly fd: number;

  private constructor(fd: number) {
    this.fd = fd;
  }

  /** An empty record at `path`, whatever was there. */
  static create(path: string): SentRecord {
    return new SentRecord(openSync(path, "w+"));
  }

  /** The record at `path`, without an entry that was cut short at its end. */
  static async open(path: string): Promise<SentRecord> {
    const r = new SentRecord(openSync(path, "r+"));
    try {
      let rest: Buffer = Buffer.alloc(0);
      for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
        const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        let from = 0;
        for (let end = b.indexOf(10); end >= 0; end = b.indexOf(10, from)) {
          r.index(JSON.parse(b.toString("utf8", from, end)) as Entry, end + 1 - from);
          from = end + 1;
        }
        rest = b.subarray(from);
      }
    } catch (e) {
      r.close();
      throw new Error(`${path}, which says where an earlier run of this import sent each document, cannot be read: ${(e as Error).message}`);
    }
    if (fstatSync(r.fd).size > r.size) ftruncateSync(r.fd, r.size);
    return r;
  }

  close(): void {
    closeSync(this.fd);
  }

  tables(): string[] {
    return [...this.spans.keys()];
  }

  /** The last line of `table` that the record has (0: none). */
  end(table: string): number {
    const w = this.waiting;
    return w?.table === table ? w.from + w.lines - 1 : (this.spans.get(table)?.at(-1)?.to ?? 0);
  }

  /** Whether it has every line of `table` up to `line`. */
  covers(table: string, line: number): boolean {
    let next = 1;
    for (const s of this.spans.get(table) ?? []) {
      if (s.from > next) break;
      next = s.to + 1;
    }
    return next > line;
  }

  /** The place of a line after `end(table)`. On disk with `flush`. */
  add(table: string, line: number, place: Place): void {
    let w = this.waiting;
    if (w && (w.table !== table || w.from + w.lines !== line || w.lines >= MAX_LINES)) this.flush(), (w = null);
    w ??= this.waiting = { table, from: line, lines: 0, runs: [], news: [] };
    const k = JSON.stringify(place);
    let n = this.numbers.get(k);
    if (n === undefined) {
      n = this.places.push(place) - 1;
      this.numbers.set(k, n);
      w.news.push(place);
    }
    const last = w.runs.at(-1);
    if (last?.[0] === n) last[1]++;
    else w.runs.push([n, 1]);
    w.lines++;
  }

  /** What `add` was given is on disk. */
  flush(): void {
    const w = this.waiting;
    if (!w) return;
    this.waiting = null;
    this.write({ t: w.table, l: w.from, ...(w.news.length ? { n: w.news } : {}), p: w.runs.map((r) => (r[1] === 1 ? r[0] : r)) });
  }

  /** Every document of `table` is in the first shard of its place alone, but those of the lines `but`. */
  settle(table: string, but: number[]): void {
    this.flush();
    this.write({ t: table, done: true, but });
  }

  settled(table: string): boolean {
    return this.done.has(table);
  }

  /** The places of `table`, asked for line by line, in order; undefined: a line that the record does not have. */
  reader(table: string): (line: number) => Place | undefined {
    this.flush();
    const spans = this.spans.get(table) ?? [];
    const done = this.done.get(table);
    let i = 0;
    let at: Span | null = null;
    let runs: Array<number | [number, number]> = [];
    let run = 0;
    let runEnd = 0;
    return (line) => {
      while (i < spans.length && spans[i]!.to < line) i++;
      const s = spans[i];
      if (!s || s.from > line) return undefined;
      if (at !== s) {
        const b = Buffer.alloc(s.size);
        readSync(this.fd, b, 0, s.size, s.at);
        runs = (JSON.parse(b.toString("utf8")) as Extract<Entry, { p: unknown }>).p;
        at = s;
        run = -1;
        runEnd = s.from - 1;
      }
      while (runEnd < line) {
        const r = runs[++run]!;
        runEnd += typeof r === "number" ? 1 : r[1];
      }
      const r = runs[run]!;
      const place = this.places[typeof r === "number" ? r : r[0]]!;
      return done && place.length > 1 && place[0] !== null && !done.has(line) ? [place[0]] : place;
    };
  }

  private write(e: Entry): void {
    const b = Buffer.from(`${JSON.stringify(e)}\n`);
    for (let n = 0; n < b.length; ) n += writeSync(this.fd, b, n, b.length - n, this.size + n);
    fsyncSync(this.fd);
    this.index(e, b.length, true);
  }

  private index(e: Entry, size: number, own = false): void {
    if ("done" in e) this.done.set(e.t, new Set(e.but));
    else {
      const lines = e.p.reduce<number>((n, r) => n + (typeof r === "number" ? 1 : r[1]), 0);
      if (!own) for (const p of e.n ?? []) this.numbers.set(JSON.stringify(p), this.places.push(p) - 1);
      let l = this.spans.get(e.t);
      if (!l) this.spans.set(e.t, (l = []));
      l.push({ from: e.l, to: e.l + lines - 1, at: this.size, size });
    }
    this.size += size;
  }
}
