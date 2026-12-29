// How old rows leave a shard for R2 (`.retain()`, #222, docs/design/cold-tier.md §7.5): when, and in which steps. Which groups go, and the
// transactions that take them out, are server `cold.ts`'s.
//
// Two rules keep a row from being lost. It leaves the shard only after R2 gave the file back as it was written, in a transaction that
// compares the row with its line. And a file's object is deleted only when nothing has named it for 30 days, which is as far as a
// restore goes back, and the shard has gone as long without one.
//
// The work runs behind the alarm, in slices with other work between them. All it needs to go on after a kill is in the shard.

import { COLD_LIMITS, DocSetHash, EmberError, coldPrefix, fileText, groupsOfLines, readLine, type ColdFile, type ColdGroup, type ColdLine, type ColdMark, type ColdStatus, type ColdStore, type ImportColdPage, type RetainRule, type RowChange } from "@freecorps/ember-server";
import { encodeJsonStable } from "@freecorps/ember-values";
import { Backoff } from "./blobs.ts";
import { withTimeout } from "./directory-merge.ts";
import { pipe } from "./replicated-publish.ts";

const DAY_MS = 86_400_000;
/** Meta: until when an import holds the mover. */
const IMPORT = "cold_import";
/** Meta: until when what reads the whole shard holds it. */
const READER = "cold_reader";
/** Meta: the last restore after which the objects that nothing names were deleted. */
const SWEPT = "cold_swept";
/** Meta: when an operator last accepted a half-saved transaction. The one of a file that was written again may have lost the new name. */
export const COLD_ACCEPTED = "cold_accepted";

export const COLD_MOVER = {
  on: true,
  /** Rows of one read, and of one transaction, but for a group that has more. */
  slice: 250,
  /** Lines parsed, or characters encoded, without other work between. */
  lines: 250,
  chars: 500_000,
  /** How long R2 may take to answer. */
  timeoutMs: 60_000,
  /** The alarm behind the work, for a shard that dies before it is done. */
  netMs: 60_000,
  retryMs: 5000,
  retryMaxMs: 3_600_000,
  /** While an index is built, or the shard is not in the catalog: longer each time, up to `retryMaxMs`. */
  waitMs: 60_000,
  /** After the last call of an import that has not ended, and after the end of one: what verifies it reads the shard's rows. */
  importMs: 7 * DAY_MS,
  importedMs: DAY_MS,
  /** After a page of an export, at least, and half as long again at most: who reads the whole shard has asked for the next one long before. */
  readerMs: 600_000,
  /** How much older than it has to be the oldest row is when the mover starts: a part of `hot`, up to this. It moves all that is old then. */
  lingerMaxMs: 30 * DAY_MS,
  lingerPart: 0.1,
  /** What one request of `ember cold verify` reads: so many files, or more than so many bytes of text. */
  verifyFiles: 16,
  verifyBytes: 16_000_000,
  /** And one of an export, whose answer has all of it. One file is given whatever its size. */
  pageBytes: 8_000_000,
  /** How long a group that does not fit in a file is left alone. */
  tooBigMs: 30 * DAY_MS,
  /** How long a file may have lines that count no more, before it is written again without them: one restore of many requests is one such write. */
  cleanMs: 3_600_000,
  /** How long such a file is left alone when R2 does not have it as it was written. */
  damagedMs: DAY_MS,
  /** From when nothing names a file until its object is deleted, and at least as long after a restore. */
  graceMs: 30 * DAY_MS,
};

export type ColdBucket = {
  put(key: string, bytes: Uint8Array, o?: { sha256: ArrayBuffer }): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(keys: string[]): Promise<unknown>;
  list(o: { prefix: string; cursor?: string }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
};
export interface ColdHost {
  shard(): string;
  store(): ColdStore;
  rules(): ReadonlyMap<string, RetainRule>;
  bucket(): ColdBucket | null;
  /** Not in a shard whose migration was refused, or that only reads: nothing is asked of its tables. */
  runs(): boolean;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  deleteMeta(key: string): void;
  /** Why no row may leave now; null: they may. */
  blocked(): string | null;
  transaction<T>(fn: () => T): T;
  /** Commits what `fn` changes, as a mutation is. */
  commit(fn: () => RowChange[]): void;
  /** Commits a change of documents that nobody can name: every subscriber starts over. */
  startOver(fn: () => void): void;
  /** When the shard was last restored to a point in time, as far as it knows; null: never. */
  restoredAt(): number | null;
  /** Until when no object may be deleted because of a restore, `graceMs` after it (`Infinity`: until the next start); 0: it may. */
  restoreHold(graceMs: number): Promise<number>;
  arm(): void;
  /** Keeps the object for it. It never rejects. */
  background(p: Promise<void>): void;
  readonly stats: { coldRows: number; coldFiles: number };
}

/** `GET cold`. `next`: when rows are to leave; `waitsFor`, `lastError`: why they do not, as in the shard's status. */
export type ColdStatusAnswer = ColdStatus & { next: number | null; waitsFor: string | null; lastError: string | null };
/** A page of `GET cold/verify`. `next`: the file to go on after. */
export type ColdVerifyAnswer = { files: number; documents: number; bytes: number; wrong: Array<{ file: number; key: string; table: string; problem: string }>; next: number | null };
/**
 * The next documents of the archive, for who reads the whole shard. `lost`: files that R2 does not have as they were written, whose documents
 * are not here. `next`: the file to go on after.
 */
export type ColdPage = { rows: ColdLine[]; lost: Array<{ file: number; key: string; table: string; documents: number; problem: string }>; next: number | null };
/** `GET import/cold`. */
export type ImportColdAnswer = (ImportColdPage | { tables: Array<{ table: string; count: number; sum: string }> }) & Pick<ColdPage, "lost" | "next">;
/** Which groups: that of a document, or those of a table whose `by` is in `[from, to)`. `after`: the answer's `next` of the request before. */
export type ColdRestoreRequest = { id?: string; table?: string; from?: number; to?: number; holdMs: number; after?: number };
/** `moved`: documents that got another `_creationTime`, less than a µs away or so, as their place was taken. `held`: the root of a group that was still in the shard, or there again, and stays until then. */
export type ColdRestoreAnswer = { groups: number; documents: number; moved: number; next: number | null; held?: string };

/** As `ColdRestoreRequest`; `all`: every group of the archive. */
export type ColdEraseRequest = { id?: string; table?: string; from?: number; to?: number; all?: true; after?: number };
/** `damaged`: the file of this request is not in R2 as it was written. With `all`, the shard forgot the `documents` that counted in it; else nothing of it was erased. */
export type ColdEraseAnswer = { groups: number; documents: number; next: number | null; damaged?: { file: number; key: string; table: string; problem: string; documents: number } };

/** R2 does not have a file as it was written. Asked again, it says the same. */
class Damaged extends EmberError {
  constructor(file: ColdFile, readonly problem: string) {
    super("StorageError", `${file.key}, with ${file.upto - file.back} old documents: ${problem} (see ember cold verify)`);
  }
}
const [LOST, UNREADABLE, OTHERS] = ["R2 does not have it", "it cannot be unpacked", "its documents are not those that left the shard"];
/** Rows may not leave now, and why. Not a failure: the mover looks again later. */
class NotNow extends Error {}
/** Lets the object do other work. */
const breathe = (): Promise<void> => new Promise((next) => setTimeout(next, 0));
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const lingerOf = (hot: number): number => Math.min(hot * COLD_MOVER.lingerPart, COLD_MOVER.lingerMaxMs);

/** The file's body, and the size of its text in memory: V8 has a character in one byte if all of a text is ASCII. */
async function zipped(groups: readonly ColdGroup[]): Promise<{ body: Uint8Array; size: number }> {
  const encoder = new TextEncoder();
  let i = 0;
  let chars = 0;
  let bytes = 0;
  const text = new ReadableStream<Uint8Array>({
    async pull(out) {
      await breathe();
      const from = i;
      for (let n = 0; i < groups.length && n < COLD_MOVER.chars; i++) for (const l of groups[i]!.lines) n += l.length;
      if (i > from) {
        const part = fileText(groups.slice(from, i));
        const encoded = encoder.encode(part);
        chars += part.length;
        bytes += encoded.length;
        out.enqueue(encoded);
      }
      if (i === groups.length) out.close();
    },
  });
  const body = await pipe(text, new CompressionStream("gzip"));
  return { body, size: bytes === chars ? chars : 2 * chars };
}

export async function linesOfFile(body: ArrayBuffer): Promise<string[]> {
  const lines = new TextDecoder().decode(await pipe(new Response(body).body!, new DecompressionStream("gzip"))).split("\n");
  lines.pop();
  return lines;
}

/** Groups that go in one transaction, and the next ones. */
function* slices(groups: readonly ColdGroup[]): Generator<ColdGroup[]> {
  for (let i = 0; i < groups.length; ) {
    const from = i;
    for (let rows = 0, chars = 0; i < groups.length; i++) {
      rows += groups[i]!.lines.length;
      for (const l of groups[i]!.lines) chars += l.length;
      if (i > from && (rows > COLD_MOVER.slice || chars > COLD_MOVER.chars)) break;
    }
    yield groups.slice(from, i);
  }
}
/** `docDigest` of each, off the thread. */
const digestsOf = (docs: ReadonlyArray<Record<string, unknown>>): Promise<Uint8Array[]> =>
  Promise.all(docs.map(async (d) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encodeJsonStable(d))))));

/** `DocSetHash` of the documents of each table. */
export async function hashOfLines(lines: readonly ColdLine[]): Promise<Array<{ table: string; count: number; sum: string }>> {
  const hashes = new Map<string, DocSetHash>();
  for (let i = 0; i < lines.length; i += COLD_MOVER.lines, await breathe()) {
    const some = lines.slice(i, i + COLD_MOVER.lines);
    for (const [n, d] of (await digestsOf(some.map((l) => l.doc))).entries()) {
      const { table } = some[n]!;
      if (!hashes.has(table)) hashes.set(table, new DocSetHash());
      hashes.get(table)!.addDigest(d);
    }
  }
  return [...hashes].map(([table, { count, sum }]) => ({ table, count, sum }));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export class ColdMover {
  private running = false;
  /** Settles when what runs has ended. */
  private work: Promise<unknown> = Promise.resolve();
  /** Operators' commands that wait for the run to end, or are at work. */
  private commands = 0;
  /** The alarm behind a run. It stays where it is until it has fired. */
  private net: number | null = null;
  private readonly retry = new Backoff(() => COLD_MOVER.retryMs, () => COLD_MOVER.retryMaxMs);
  /** As `retry`, when something else has to end first. */
  private readonly wait = new Backoff(() => COLD_MOVER.waitMs, () => COLD_MOVER.retryMaxMs);
  /** Meta `IMPORT`; undefined: read it again. */
  private importUntil: number | undefined;
  /** Meta `READER`, as `importUntil`. */
  private readerUntil: number | undefined;
  /** Until then no object may be deleted. */
  private notDeleting = 0;
  /** As `retry`, of what is deleted in R2: no row waits for it. Why it failed. */
  private readonly deleting = new Backoff(() => COLD_MOVER.retryMs, () => COLD_MOVER.retryMaxMs);
  private notDeleted: string | null = null;
  /** By name, files that could not be written again: until when each is left alone, and why. A start forgets it, and looks again. */
  private readonly damaged = new Map<string, { until: number; why: string }>();
  /** By table, its first row to leave; undefined: read it again. */
  private readonly heads = new Map<string, { at: number; id: string } | null>();
  /** Whether a file is open; when the next object is to be deleted, a file written again, and what a restore left in R2 looked for. Undefined: read it again. */
  private files: { open: boolean; deleteAt: number | null; cleanAt: number | null; sweepAt: number | null } | undefined;
  /** Why the last run failed; null: it went. */
  private failed: string | null = null;
  /** What the last run waited for, until one goes well. */
  waitsFor: string | null = null;

  constructor(private readonly host: ColdHost) {}

  /** Rows were written by something else than a commit, or an index is ready. */
  changed(): void {
    this.heads.clear();
    this.files = this.importUntil = this.readerUntil = undefined;
  }

  /** A transaction, or a part of one, rolled back: what it wrote is not there. */
  rolledBack(): void {
    this.files = this.importUntil = this.readerUntil = undefined;
  }

  /**
   * A call of an import, in the transaction of what it wrote: a group whose children are still to come would leave without them, and they could not follow. It is written again
   * once an hour, not at each call.
   */
  holdForImport(): void {
    const until = Date.now() + COLD_MOVER.importMs;
    if (this.host.rules().size && this.importHold() < until - 3_600_000) this.host.setMeta(IMPORT, String((this.importUntil = until)));
  }
  releaseImport(): void {
    if (this.host.rules().size) this.host.setMeta(IMPORT, String((this.importUntil = Date.now() + COLD_MOVER.importedMs)));
  }
  private importHold(): number {
    return (this.importUntil ??= Number(this.host.getMeta(IMPORT) ?? 0));
  }
  private readerHold(): number {
    return (this.readerUntil ??= Number(this.host.getMeta(READER) ?? 0));
  }
  /** Until when, and why, no row leaves though it is old enough. */
  private held(): number {
    return Math.max(this.importHold(), this.readerHold());
  }
  private heldBy(now: number): string | null {
    return this.importHold() > now ? "an import" : this.readerHold() > now ? "an export" : null;
  }

  /**
   * For each page of what reads the whole shard: no row leaves for a while, so that each is on one page, and not on two or on none. `mark`: what
   * the archive was at the page before, or `"1"` at the first. Gives what it is; null: no row ever leaves this shard.
   */
  reading(mark: string): ColdMark | null {
    const store = this.host.store();
    if (!this.host.rules().size && !store.hasTables()) return null;
    const until = Date.now() + COLD_MOVER.readerMs;
    // (Not written at each page.)
    if (this.readerHold() < until) this.host.transaction(() => this.host.setMeta(READER, String((this.readerUntil = until + COLD_MOVER.readerMs / 2))));
    const now = store.mark();
    if (mark !== "1" && mark !== now.mark) throw new EmberError("ArchiveChanged", `the old rows of ${this.host.shard()} in R2 changed while they were read (ember cold restore or erase, or a pause of more than ${COLD_MOVER.readerMs / 60_000} minutes): run it again`);
    return now;
  }
  /** The documents of the next files after `after`, once `reading`. */
  async page(mark: string, after: number): Promise<ColdPage> {
    const out: ColdPage = { rows: [], lost: [], next: null };
    const store = this.host.store();
    let [files, bytes] = [0, 0];
    for (const { id } of store.readable().filter((f) => f.id > after)) {
      const f = store.file(id)!;
      if (files && (files === COLD_MOVER.verifyFiles || bytes + f.size > COLD_MOVER.pageBytes)) return out;
      files++;
      bytes += f.size;
      const lines: ColdLine[] = [];
      const problem = await this.lines(f, (line) => lines.push(line));
      // It is the file that `mark` speaks of, and so are its lines that count.
      this.reading(mark);
      if (problem !== undefined) out.lost.push({ file: id, key: f.key, table: f.table, documents: f.upto - f.back, problem });
      else for (const line of store.countedNow(f, lines)) out.rows.push(line);
      out.next = id;
    }
    out.next = null;
    return out;
  }

  /** What keeps old rows in the shard, for its status. */
  trouble(): { oldRows?: { waitsFor: string | null; lastError: string | null } } {
    const now = Date.now();
    if (this.idle || !this.nextAt(now).length) return {};
    const move = this.moveAt(now);
    const waitsFor = move === null || move > now ? null : (this.heldBy(now) ?? this.waitsFor);
    return waitsFor === null && this.lastError === null ? {} : { oldRows: { waitsFor, lastError: this.lastError } };
  }

  onChanges(changes: readonly RowChange[]): void {
    if (!this.heads.size) return;
    for (const c of changes) {
      const head = this.heads.get(c.table);
      if (head === undefined) continue;
      if (head?.id === c.id) {
        this.heads.delete(c.table);
        continue;
      }
      const at = c.after && this.host.rules().get(c.table)!.at(c.after);
      if (typeof at === "number" && (!head || at < head.at)) this.heads.set(c.table, { at, id: c.id });
    }
  }

  private look(): NonNullable<ColdMover["files"]> {
    if (this.files) return this.files;
    const store = this.host.store();
    const gone = store.files("gone").map((f) => f.at);
    const dirty = store.dirty(Infinity).map((f) => Math.max(f.at, (this.damaged.get(f.key)?.until ?? 0) - COLD_MOVER.cleanMs));
    const nameless = this.namelessSince();
    const first = (at: number[], ms: number) => (at.length ? Math.min(...at) + ms : null);
    return (this.files = {
      open: store.files("writing", "moving").length > 0,
      deleteAt: first(gone, COLD_MOVER.graceMs),
      cleanAt: first(dirty, COLD_MOVER.cleanMs),
      sweepAt: nameless > Number(this.host.getMeta(SWEPT) ?? 0) ? nameless + COLD_MOVER.graceMs : null,
    });
  }
  /** What is wrong, for whoever inspects the shard. */
  get lastError(): string | null {
    const why = this.failed ?? this.notDeleted;
    if (why !== null || !this.damaged.size) return why;
    // (An operator's command may have ended what was wrong with one.)
    return this.host.store().readable().map((f) => this.damaged.get(f.key)?.why).find((x) => x !== undefined) ?? null;
  }

  /** The last time after which R2 may have objects of this shard that nothing names. */
  private namelessSince(): number {
    return Math.max(this.host.restoredAt() ?? 0, Number(this.host.getMeta(COLD_ACCEPTED) ?? 0));
  }

  /** When rows are to leave next; null: none, as things are. */
  private moveAt(now: number): number | null {
    if (this.look().open) return 0;
    let first: number | null = null;
    for (const rule of new Set(this.host.rules().values())) {
      let head = this.heads.get(rule.table);
      if (head === undefined) this.heads.set(rule.table, (head = this.host.store().next(rule, now)));
      if (head && (first === null || head.at + lingerOf(rule.spec.hot) < first)) first = head.at + lingerOf(rule.spec.hot);
    }
    return first;
  }

  private get idle(): boolean {
    return !COLD_MOVER.on || !this.host.runs() || (!this.host.rules().size && !this.host.store().hasTables()) || !this.host.bucket();
  }

  nextAt(now: number): number[] {
    if (this.idle) return [];
    if (this.running) return [(this.net ??= now + COLD_MOVER.netMs)];
    const at: number[] = [];
    // (An import does not say what it writes: `onChanges` hears of commits.)
    if (this.importHold() > now) this.heads.clear();
    const move = this.moveAt(now);
    if (move !== null) at.push(Math.max(move, this.retry.until, this.wait.until, this.held()));
    const { deleteAt, cleanAt, sweepAt } = this.look();
    for (const t of [deleteAt, sweepAt]) if (t !== null) at.push(Math.max(t, this.deleting.until, this.retry.until, this.notDeleting));
    if (cleanAt !== null) at.push(Math.max(cleanAt, this.retry.until, this.wait.until, this.held()));
    return at;
  }

  /** In an alarm turn: starts what is due, and does not wait for it. */
  turn(now: number): void {
    if (this.net !== null && this.net <= now) this.net = null;
    if (this.running || !this.nextAt(now).some((at) => at <= now)) return;
    this.running = true;
    const work = (this.work = this.run(now)
        .then(
          () => {
            this.retry.went();
            this.wait.went();
            this.failed = null;
            this.waitsFor = null;
          },
          (e: unknown) => {
            if (e instanceof NotNow) return void (this.wait.failed(), (this.waitsFor = e.message));
            console.error(`ember: ${this.host.shard()}: old rows could not go to R2 (they stay in the shard, and it is tried again)`, e);
            this.failed = messageOf(e);
            this.retry.failed();
          },
        )
        .finally(() => {
          this.running = false;
          this.net = null;
          this.changed();
          this.host.arm();
        }));
    this.host.background(work);
  }

  /** Runs `f` while no row leaves: a run that goes on stops at its next step, and is taken up again after. */
  private async alone<T>(f: () => Promise<T>): Promise<T> {
    this.commands++;
    try {
      while (this.running) await this.work;
      this.running = true;
      const work = f();
      this.work = work.catch(() => undefined);
      try {
        return await work;
      } finally {
        this.running = false;
      }
    } finally {
      this.commands--;
      this.wait.went();
      this.waitsFor = this.net = null;
      this.changed();
      this.host.arm();
    }
  }

  /** After each wait: what stops the mover may have begun. */
  private check(top?: string): ColdBucket {
    const bucket = this.host.bucket();
    const held = this.heldBy(Date.now());
    const why = !bucket || !this.host.runs() ? "the shard stopped" : this.commands ? "an operator's command" : held ?? (top !== undefined && !this.host.store().ready(top) ? "an index that is being built" : this.host.blocked());
    if (why !== null) throw new NotNow(why);
    return bucket!;
  }

  /** `until`: rows that are old enough then go, so that a run ends. */
  private async run(until: number): Promise<void> {
    await this.deletes();
    this.check();
    const store = this.host.store();
    // The object died before R2 was known to have them.
    for (const f of store.files("writing")) this.host.transaction(() => store.end(f, Date.now()));
    for (const f of store.files("moving")) {
      const groups = await this.intact(f, () => this.fetch(f));
      if (groups) await this.move(f, groups);
      // The rest of its rows leaves by another one.
      else this.host.transaction(() => store.end(f, Date.now()));
    }
    for (const rule of new Set(this.host.rules().values())) {
      if (!store.ready(rule.table)) continue;
      for (let groups; (groups = await this.collect(rule, until)).length; ) await this.move(await this.write(rule, groups), groups);
    }
    for (const key of this.damaged.keys()) if (!store.dirty(Infinity).some((f) => f.key === key)) this.damaged.delete(key);
    for (const f of store.dirty(until - COLD_MOVER.cleanMs)) if ((this.damaged.get(f.key)?.until ?? 0) <= Date.now()) await this.intact(f, () => this.rewrite(f, () => false, () => this.check()));
  }
  /** Null when R2 does not have the file as it was written, which holds nothing else back. */
  private async intact<T>(file: ColdFile, f: () => Promise<T>): Promise<T | null> {
    try {
      const done = await f();
      this.damaged.delete(file.key);
      return done;
    } catch (e) {
      if (!(e instanceof Damaged)) throw e;
      console.error(`ember: ${this.host.shard()}: ${e.message}`);
      this.damaged.set(file.key, { until: Date.now() + COLD_MOVER.damagedMs, why: e.message });
      return null;
    }
  }
  /** What nothing names any more goes from R2. */
  private async deletes(): Promise<void> {
    if (this.deleting.until > Date.now()) return;
    try {
      await this.deleteGone();
      await this.sweep();
      this.deleting.went();
      this.notDeleted = null;
    } catch (e) {
      console.error(`ember: ${this.host.shard()}: files of old rows that nothing names could not be deleted (it is tried again)`, e);
      this.notDeleted = messageOf(e);
      this.deleting.failed();
    }
  }

  /** The next groups, as many as a file takes. */
  private async collect(rule: RetainRule, until: number): Promise<ColdGroup[]> {
    const out: ColdGroup[] = [];
    let rows = 0;
    let chars = 0;
    for (let cursor: Uint8Array | null = null; ; await breathe()) {
      this.check(rule.table);
      const tooBig: string[] = [];
      const page = this.host.store().read(rule, until, cursor, { rows: COLD_MOVER.slice, chars: COLD_MOVER.chars }, (id) => tooBig.push(id));
      if (tooBig.length) this.host.transaction(() => tooBig.forEach((id) => this.host.store().hold(id, Date.now() + COLD_MOVER.tooBigMs, "size")));
      for (const g of page.groups) {
        rows += g.lines.length;
        for (const l of g.lines) chars += l.length + 1;
        if (rows > COLD_LIMITS.rows || chars > COLD_LIMITS.chars) return out;
        out.push(g);
      }
      if (!page.cursor) return out;
      cursor = page.cursor;
    }
  }

  private async write(rule: RetainRule, groups: ColdGroup[]): Promise<ColdFile> {
    const store = this.host.store();
    const { file, ...sizes } = await this.put(rule.table, groups, () => this.check(rule.table), (key) => store.claim(rule, key, Date.now()));
    this.host.transaction(() => store.written(file, groups, sizes, Date.now()));
    return file;
  }
  /** A new object of these groups, which R2 gave back as it was written. `bucket` throws when it may not go on, after each wait. */
  private async put(table: string, groups: readonly ColdGroup[], bucket: () => ColdBucket, claim: (key: string) => ColdFile): Promise<{ file: ColdFile; bytes: number; size: number }> {
    const { body, size } = await zipped(groups);
    const sha256 = await crypto.subtle.digest("SHA-256", body as Uint8Array<ArrayBuffer>);
    const r2 = bucket();
    // A name that no other attempt has: whatever lands late in R2 is nobody's file.
    const key = `${coldPrefix(this.host.shard())}${table}/${crypto.randomUUID()}.ndjson.gz`;
    const file = this.host.transaction(() => claim(key));
    this.files = undefined;
    await withTimeout(r2.put(key, body, { sha256 }), COLD_MOVER.timeoutMs, `R2 (put ${key})`);
    const back = await this.get(r2, key);
    if (!back || !sameBytes(new Uint8Array(back), body)) throw new EmberError("StorageError", `R2 ${back ? "has other bytes in" : "does not have"} ${key}, which was just written`);
    bucket();
    this.host.stats.coldFiles++;
    return { file, bytes: body.length, size };
  }

  /**
   * Writes a file again without the lines that count no more, and without the groups that `erase` names, which end here. Everything is in R2
   * before the shard changes anything, in one transaction. `bucket`: as of `put`.
   */
  private async rewrite(file: ColdFile, erase: (g: ColdGroup) => boolean, bucket: () => ColdBucket): Promise<{ groups: number; documents: number }> {
    const store = this.host.store();
    const all = await this.groupsOf(bucket(), file);
    bucket();
    const mine: ColdGroup[] = [];
    let n = 0;
    for (const g of all) if ((n += g.lines.length) <= file.upto) mine.push(g);
    const there = store.counting(file, mine);
    const [kept, erased] = [there.filter((g) => !erase(g)), there.filter(erase)];
    if (kept.length === all.length) return { groups: 0, documents: 0 };
    const sum = new DocSetHash();
    for (const s of slices(kept)) for (const d of await digestsOf(s.flatMap((g) => g.lines.map((l) => readLine(l).doc)))) sum.addDigest(d);
    const to = kept.length ? await this.put(file.table, kept, bucket, (key) => store.claimAgain(file, key, Date.now())) : null;
    let documents = 0;
    this.host.commit(() => {
      const r = store.rewritten(file, to && to.file, kept, erased, { bytes: to?.bytes ?? 0, size: to?.size ?? 0, sum: sum.sum }, Date.now());
      documents = r.rows;
      return r.changes;
    });
    this.files = undefined;
    await breathe();
    return { groups: erased.length, documents };
  }

  private get(bucket: ColdBucket, key: string): Promise<ArrayBuffer | null> {
    return withTimeout((async () => (await bucket.get(key))?.arrayBuffer() ?? null)(), COLD_MOVER.timeoutMs, `R2 (get ${key})`);
  }

  /** A file that was left open, from R2. */
  private fetch(file: ColdFile): Promise<ColdGroup[]> {
    return this.groupsOf(this.check(file.table), file);
  }
  /** All of a file, also the lines that do not count. One that R2 did not keep as it was is not made to look whole. */
  private async groupsOf(bucket: ColdBucket, file: ColdFile): Promise<ColdGroup[]> {
    const body = await this.get(bucket, file.key);
    if (!body) throw new Damaged(file, LOST!);
    const lines = await linesOfFile(body).catch(() => {
      throw new Damaged(file, UNREADABLE!);
    });
    const out: ColdGroup[] = [];
    if (!(await this.whole(file, lines, (some) => groupsOfLines(some, file.table, file.by, out)))) throw new Damaged(file, OTHERS!);
    return out;
  }
  /** Gives `each` some of the lines at a time. Answers whether they are lines of old rows, and those that counted when the file was asked for the ones that left (more may since). */
  private async whole(file: ColdFile, lines: readonly string[], each: (some: string[]) => unknown): Promise<boolean> {
    const hash = new DocSetHash();
    for (let i = 0; i < lines.length; i += COLD_MOVER.lines, await breathe()) {
      const some = lines.slice(i, i + COLD_MOVER.lines);
      let left: Array<Record<string, unknown>>;
      try {
        each(some);
        left = some.slice(0, Math.max(0, file.upto - i)).map((l) => readLine(l).doc);
      } catch {
        return false;
      }
      for (const d of await digestsOf(left)) hash.addDigest(d);
    }
    // (The sum of none is written as 0.)
    return !file.upto || hash.sum === file.sum;
  }

  /** The file's groups leave the shard, from `upto` on. */
  private async move(file: ColdFile, groups: readonly ColdGroup[]): Promise<void> {
    const store = this.host.store();
    let i = 0;
    for (let n = 0; n < file.upto; i++) n += groups[i]!.lines.length;
    let ended = false;
    for (const slice of slices(groups.slice(i))) {
      if (ended) break;
      const digests = await digestsOf(slice.flatMap((g) => g.lines.map((l) => readLine(l).doc)));
      await breathe();
      this.check(file.table);
      let moved = 0;
      this.host.commit(() => {
        const r = store.move(file, slice, digests, Date.now());
        ({ moved, ended } = r);
        return r.changes;
      });
      this.host.stats.coldRows += moved;
      await breathe();
    }
    this.host.transaction(() => store.end(file, Date.now()));
    this.files = undefined;
    if (!file.upto) throw new Error(`no row of ${file.key} could leave: its first group, ${groups[0]?.id}, is not as it was read`);
  }

  // ---------------------------------------------------------------------------------------------- for operators

  status(): ColdStatusAnswer {
    const now = Date.now();
    const next = this.idle ? null : this.moveAt(now);
    return { ...this.host.store().status(now), next: next === null ? null : Math.max(next, this.held(), this.retry.until, this.wait.until), waitsFor: null, lastError: null, ...this.trouble().oldRows };
  }

  /** The next files after `after`, each read from R2 and compared with what the shard says of it. */
  async verify(after: number): Promise<ColdVerifyAnswer> {
    const out: ColdVerifyAnswer = { files: 0, documents: 0, bytes: 0, wrong: [], next: null };
    const store = this.host.store();
    for (const { id } of store.readable().filter((f) => f.id > after)) {
      if (out.files === COLD_MOVER.verifyFiles || out.bytes >= COLD_MOVER.verifyBytes) return out;
      const f = store.file(id);
      out.next = id;
      if (!f) continue;
      out.files++;
      out.bytes += f.size;
      let read = f;
      let problem = await this.problem(f);
      // It may have been written again meanwhile, under another name.
      for (let now; (now = store.file(id)) && now.key !== read.key; ) problem = await this.problem((read = now));
      const now = store.file(id);
      if (now) out.documents += now.upto - now.back;
      if (problem !== undefined && now) out.wrong.push({ file: id, key: now.key, table: f.table, problem });
    }
    out.next = null;
    return out;
  }
  private async problem(f: ColdFile): Promise<string | undefined> {
    const ids: Array<{ table: string; id: string }> = [];
    const problem = await this.lines(f, ({ table, doc }) => ids.push({ table, id: doc._id }));
    const now = this.host.store().file(f.id);
    return problem ?? (now && this.host.store().wrong(now, ids));
  }
  /** Each line of a file from R2, those that do not count too. Answers why it is not the one that was written; undefined: it is. */
  private async lines(f: ColdFile, each: (line: ColdLine) => unknown): Promise<string | undefined> {
    const body = await this.get(this.bucket(), f.key);
    if (!body) return LOST;
    const lines = await linesOfFile(body).catch(() => null);
    if (!lines) return UNREADABLE;
    return (await this.whole(f, lines, (some) => some.map(readLine).forEach(each))) ? undefined : OTHERS;
  }
  private bucket(): ColdBucket {
    const bucket = this.host.bucket();
    if (!bucket) throw new EmberError("StorageError", "the shard has no files bucket (resources.files in ember.json)");
    return bucket;
  }
  /** Before a command changes anything: R2 took its time, and the shard may have been stopped since. */
  private command(): ColdBucket {
    const blocked = this.host.runs() ? this.host.blocked() : "the shard stopped";
    if (blocked !== null) throw new EmberError("Unavailable", `the archive cannot change now, since ${blocked} goes first: try again`);
    return this.bucket();
  }

  /** Puts groups of one file back into the shard; `next`: there may be more in the files after it. */
  restore(o: ColdRestoreRequest): Promise<ColdRestoreAnswer> {
    return this.alone(async () => {
      const store = this.host.store();
      const out: ColdRestoreAnswer = { groups: 0, documents: 0, moved: 0, next: null };
      const { id, from = -Infinity, to = Infinity } = o;
      const files = (id !== undefined ? store.filesNow(id) : store.readable().filter((f) => f.table === o.table && f.lo! < to && f.hi! >= from)).filter((f) => f.id > (o.after ?? 0));
      const [file] = files;
      if (!file) {
        if (id === undefined || o.after) return out;
        this.command();
        const held = this.host.transaction(() => store.holdHere(id, Date.now() + o.holdMs, Date.now()));
        return held === null ? out : { ...out, held };
      }
      const all = await this.groupsOf(this.bucket(), file);
      const groups = all.filter((g) => (id !== undefined ? g.lines.some((l) => readLine(l).doc._id === id) : g.by >= from && g.by < to));
      for (const slice of slices(groups)) {
        this.command();
        this.host.commit(() => {
          const r = store.restore(file, slice, Date.now() + o.holdMs, Date.now());
          out.groups += r.groups;
          out.documents += r.rows;
          out.moved += r.moved;
          return r.changes;
        });
        await breathe();
      }
      if (files.length > 1) out.next = file.id;
      return out;
    });
  }

  /** Deletes groups of one file for good; `next`: there may be more in the files after it. One that is damaged holds back no other. */
  erase(o: ColdEraseRequest): Promise<ColdEraseAnswer> {
    return this.alone(async () => {
      const store = this.host.store();
      const { id, from = -Infinity, to = Infinity } = o;
      const files = (id !== undefined ? store.filesNow(id) : store.readable().filter((f) => o.all || (f.table === o.table && f.lo! < to && f.hi! >= from))).filter((f) => f.id > (o.after ?? 0));
      const [file] = files;
      if (!file) return { groups: 0, documents: 0, next: null };
      this.command();
      // (Its other rows leave by another file.)
      if (file.state === "moving") this.host.transaction(() => store.end(file, Date.now()));
      const next = files.length > 1 ? file.id : null;
      const erase = (g: ColdGroup) => {
        if (id === undefined) return o.all || (g.by >= from && g.by < to);
        if (g.id !== id && g.lines.some((l) => readLine(l).doc._id === id)) throw new EmberError("ValidationError", `${id} is in the group of ${g.id}, which is erased as a whole: name that one`);
        return g.id === id;
      };
      try {
        return { ...(await this.rewrite(file, erase, () => this.command())), next };
      } catch (e) {
        if (!(e instanceof Damaged)) throw e;
        this.command();
        if (o.all) this.host.startOver(() => store.drop(file, Date.now()));
        return { groups: 0, documents: 0, next, damaged: { file: file.id, key: file.key, table: file.table, problem: e.problem, documents: file.upto - file.back } };
      }
    });
  }

  /**
   * After a restore to a point in time the shard knows nothing of the files that were made since, and what an operator accepted may lack the
   * last one. Nor does anything name them, but an undo of that, so they stay as long as others.
   */
  private async sweep(): Promise<void> {
    const { sweepAt } = this.look();
    if (sweepAt === null || sweepAt > Date.now() || this.notDeleting > Date.now()) return;
    if (!(await this.mayDelete())) return;
    const since = this.namelessSince();
    const prefix = coldPrefix(this.host.shard());
    for (let cursor: string | undefined; ; ) {
      const bucket = this.host.bucket();
      if (!bucket || !this.host.runs()) return;
      const page = await withTimeout(bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) }), COLD_MOVER.timeoutMs, "R2 (list of this shard's old rows)");
      // (A file has its name here before it is in R2.)
      const nobodys = this.host.store().nameless(page.objects.map((x) => x.key));
      if (nobodys.length) await withTimeout(bucket.delete(nobodys), COLD_MOVER.timeoutMs, `R2 (delete of ${nobodys.length} files without a name)`);
      if (!page.truncated || page.cursor === undefined) break;
      cursor = page.cursor;
    }
    this.host.transaction(() => this.host.setMeta(SWEPT, String(since)));
    this.files = undefined;
  }
  /** Whether no restore says that a file may still be named by what it brings back. */
  private async mayDelete(): Promise<boolean> {
    const until = await this.host.restoreHold(COLD_MOVER.graceMs);
    if (until > 0) this.notDeleting = Number.isFinite(until) ? until : Date.now() + COLD_MOVER.waitMs;
    return until <= 0;
  }

  private async deleteGone(): Promise<void> {
    const { deleteAt } = this.look();
    if (deleteAt === null || deleteAt > Date.now() || this.notDeleting > Date.now()) return;
    if (!(await this.mayDelete())) return;
    const bucket = this.host.bucket();
    if (!bucket) return;
    // (R2 deletes up to 1,000 objects in one call.) Killed in between, the next run deletes them again, which does nothing.
    const { ids, keys } = this.host.store().forgotten(Date.now() - COLD_MOVER.graceMs, 1000);
    if (keys.length) await withTimeout(bucket.delete(keys), COLD_MOVER.timeoutMs, `R2 (delete of ${keys.length} files of old rows)`);
    this.host.transaction(() => this.host.store().forget(ids));
    this.files = undefined;
  }
}
