// Where `ember import convex <snapshot.zip>` sent each document (#813): a local file beside its state file. A `route` that
// changed between two runs would leave a document in two shards, and nothing else knows the first one.
//
// JSON Lines, only ever appended to, each entry on disk before the requests it speaks of. So a stop in the middle of an
// append leaves an entry without its end, of documents that were not sent: `open` leaves it out.
//   { t, l, s, p }  the documents of table `t` from its line `l` on: `s[p[i]]` is the place of line `l + i`

import { closeSync, createReadStream, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";

/** The shard a document goes to (null: none now), then the others that earlier runs sent it to. */
export type Place = readonly [to: string | null, ...others: string[]];

type Entry = { t: string; l: number; s: Place[]; p: number[] };
type Span = { from: number; to: number; at: number; size: number };

const MAX_LINES = 5000;

export class SentRecord {
  private readonly spans = new Map<string, Span[]>();
  private size = 0;
  private waiting: Entry | null = null;
  /** The places of `waiting`, by their text. */
  private readonly numbers = new Map<string, number>();
  private readonly fd: number;
  private readonly lazy: boolean;

  private constructor(fd: number, lazy = false) {
    this.fd = fd;
    this.lazy = lazy;
  }

  /** An empty record at `path`, whatever was there. `lazy`: it is on disk only with `sync`. */
  static create(path: string, lazy = false): SentRecord {
    return new SentRecord(openSync(path, "w+"), lazy);
  }

  /** The record at `path`, without an entry that was cut short at its end. `look`: the file stays as it is. */
  static async open(path: string, look = false): Promise<SentRecord> {
    const r = new SentRecord(openSync(path, look ? "r" : "r+"));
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
      throw new Error(`${path}, which says where an earlier run of this import sent each document, is damaged: ${(e as Error).message}. Nothing was sent. If \`route\` and \`transform\` are as they were, move the file away and run again; if not, no run can say which shards have a document already, and a new, empty environment is the safe way`);
    }
    if (!look && fstatSync(r.fd).size > r.size) ftruncateSync(r.fd, r.size);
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
    return w?.t === table ? w.l + w.p.length - 1 : (this.spans.get(table)?.at(-1)?.to ?? 0);
  }

  /** Whether one of `lines` of `table` has no place in it. */
  lacks(table: string, lines: { last: number; has(line: number): boolean }): boolean {
    let line = 1;
    for (const s of this.spans.get(table) ?? []) {
      for (const end = Math.min(s.from - 1, lines.last); line <= end; line++) if (lines.has(line)) return true;
      line = s.to + 1;
    }
    for (; line <= lines.last; line++) if (lines.has(line)) return true;
    return false;
  }

  /** The place of a line after `end(table)`. On disk with `flush`. */
  add(table: string, line: number, place: Place): void {
    const last = this.waiting;
    if (last && (last.t !== table || last.l + last.p.length !== line || last.p.length >= MAX_LINES)) this.flush();
    const w = (this.waiting ??= { t: table, l: line, s: [], p: [] });
    const k = JSON.stringify(place);
    let n = this.numbers.get(k);
    if (n === undefined) this.numbers.set(k, (n = w.s.push(place) - 1));
    w.p.push(n);
  }

  sync(): void {
    this.flush();
    fsyncSync(this.fd);
  }

  /** What `add` was given is on disk. */
  flush(): void {
    const e = this.waiting;
    if (!e) return;
    this.waiting = null;
    this.numbers.clear();
    const b = Buffer.from(`${JSON.stringify(e)}\n`);
    for (let n = 0; n < b.length; ) n += writeSync(this.fd, b, n, b.length - n, this.size + n);
    if (!this.lazy) fsyncSync(this.fd);
    this.index(e, b.length);
  }

  /** The places of `table`, asked for line by line, in order; undefined: a line that the record does not have. */
  reader(table: string): (line: number) => Place | undefined {
    this.flush();
    const spans = this.spans.get(table) ?? [];
    let i = 0;
    let e: Entry | null = null;
    return (line) => {
      for (; i < spans.length && spans[i]!.to < line; i++) e = null;
      const s = spans[i];
      if (!s || s.from > line) return undefined;
      if (!e) {
        const b = Buffer.alloc(s.size);
        readSync(this.fd, b, 0, s.size, s.at);
        e = JSON.parse(b.toString("utf8")) as Entry;
      }
      return e.s[e.p[line - e.l]!];
    };
  }

  private index(e: Entry, size: number): void {
    const l = this.spans.get(e.t) ?? [];
    l.push({ from: e.l, to: e.l + e.p.length - 1, at: this.size, size });
    this.spans.set(e.t, l);
    this.size += size;
  }
}
