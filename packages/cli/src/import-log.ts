// What a run sent of its plan (docs/design/import-at-scale.md §3), as JSON Lines that are only ever appended to. A request is on disk
// before it is sent, and its answer after. So a stop at any moment leaves each document as sent, not sent, or perhaps sent.

import { closeSync, createReadStream, existsSync, fsync, fsyncSync, ftruncateSync, openSync, writeSync } from "node:fs";

export type LogEntry =
  | { plan: string }
  /** Request `n` to shard `s`: of each of its tables the lines `from`..`to`, in the plan's order. `old`: to a runtime that cannot be asked what became of it. */
  | { s: string; n: number; d: Array<[table: string, from: number, to: number]>; old?: true }
  /** Its answer, for each of those tables. */
  | { a: string; n: number; r: Array<[written: number, invalid: number]> }
  /** It wrote no document: the shard refused it, or closed it, or it never got as far. */
  | { a: string; n: number; no: true };

export class ImportLog {
  private size = 0;
  private syncing: Promise<void> | null = null;
  private next: Promise<void> | null = null;
  private readonly fd: number;

  private readonly looks: boolean;

  private constructor(fd: number, looks = false) {
    this.fd = fd;
    this.looks = looks;
  }

  static create(path: string, plan: string): ImportLog {
    const log = new ImportLog(openSync(path, "w+"));
    log.note({ plan });
    fsyncSync(log.fd);
    return log;
  }

  /** The log at `path`, each whole entry given to `each`. An entry that was cut short at its end goes. null: it is not the log of `plan`. `look`: the file stays as it is. */
  static async open(path: string, plan: string, each: (e: LogEntry) => void, look = false): Promise<ImportLog | null> {
    if (!existsSync(path)) return null;
    let size = 0;
    let rest: Buffer = Buffer.alloc(0);
    let first = true;
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
      const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let from = 0;
      for (let end = b.indexOf(10); end >= 0; end = b.indexOf(10, from)) {
        let e: LogEntry;
        try {
          e = JSON.parse(b.toString("utf8", from, end)) as LogEntry;
        } catch (x) {
          throw new Error(`${path}, which says what an earlier run of this import sent, is damaged: ${(x as Error).message}. Nothing was sent. Move its folder away and run the import again with --fresh: every document is then sent again, over what the app changed since`);
        }
        if (first && (e as { plan?: string }).plan !== plan) return null;
        if (!first) each(e);
        first = false;
        size += end + 1 - from;
        from = end + 1;
      }
      rest = b.subarray(from);
    }
    if (first) return null;
    const log = new ImportLog(openSync(path, look ? "r" : "r+"), look);
    if (!look) ftruncateSync(log.fd, size);
    log.size = size;
    return log;
  }

  /** Written, and on disk with the next `sync`. */
  note(e: LogEntry): void {
    const b = Buffer.from(`${JSON.stringify(e)}\n`);
    for (let n = 0; n < b.length; ) n += writeSync(this.fd, b, n, b.length - n, this.size + n);
    this.size += b.length;
  }

  /** What was noted is on disk. Those who ask while one is under way share the next one. */
  sync(): Promise<void> {
    if (!this.syncing) return (this.syncing = this.flush().finally(() => (this.syncing = null)));
    return (this.next ??= this.syncing.catch(() => {}).then(() => {
      this.next = null;
      return this.sync();
    }));
  }

  private flush(): Promise<void> {
    return new Promise((resolve, reject) => fsync(this.fd, (e) => (e ? reject(e) : resolve())));
  }

  /** No request may be under way. */
  async close(): Promise<void> {
    await (this.next ?? this.syncing)?.catch(() => {});
    if (this.looks) return closeSync(this.fd);
    try {
      fsyncSync(this.fd);
    } finally {
      closeSync(this.fd);
    }
  }
}
