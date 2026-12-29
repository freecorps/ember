// The plan of `ember import convex` (docs/design/import-at-scale.md §2): every document that is still to be sent, in local files by shard,
// before the first request. A folder:
//   plan.json      what it is, written last: a folder without it is no plan
//   <n>            part n: a line for each document, `[shard, table, _creationTime, _id, line, bodies]`, a tab, and the document's JSON
//   <n>.bodies     the bytes of its `v.blob()` bodies, one after another
//   places.jsonl   the shard of each line that is planned (import-record.ts)
//   sent.jsonl     of a `--fresh`: the record that takes the place of the import's own
//   refs.jsonl     the files that documents name, with the shards of those documents
//   log.jsonl      what was sent of it (import-log.ts)

import { createHash, randomBytes, type Hash } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OutBody } from "./import-bodies.ts";
import { replaceFile, syncFolder } from "./import-files.ts";
import { splitLines } from "./zip.ts";

/** A body in `<part>.bodies`: id, size, whether it is text, and where it starts. */
type BodyRef = [id: string, size: number, text: 0 | 1, at: number];
type Head = [shard: string, table: number, ct: number | null, id: string, line: number, bodies?: BodyRef[]];

/** A document of a plan. `json` is its wire JSON; none: only its bodies go (the shard has the document, and lacks them). */
export type PlannedDoc = { shard: string; table: number; ct: number | null; id: string; line: number; json: string; bodies: OutBody[] };

/** `docs`: its lines, those that are only bodies too. */
export type PlanPart = { docs: number; size: number; sha256: string; bodies: number; bodiesSha256: string };

const MB = 1024 * 1024;
const BUFFERS = 128 * MB;
/** What a part is meant to have. Smaller ones are more shards at once in the same memory. */
const PART_BYTES = 16 * MB;
const MAX_PARTS = 1024;
/** The most that is sorted at once. */
const SORT_BYTES = 64 * MB;

/** How many parts for so many bytes of documents. */
export const partsFor = (bytes: number, each = PART_BYTES): number => Math.min(MAX_PARTS, Math.max(1, Math.ceil(bytes / each)));

/** A number that says nothing but which shard it is of, the same on every machine. */
export const shardHash = (shard: string): number => createHash("sha256").update(shard).digest().readUInt32BE(0);

export const syncFile = (path: string): void => {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

export class PlanWriter {
  private readonly parts: Array<{ lines: string[]; bytes: number; docs: number; size: number; hash: Hash; bodies: Uint8Array[]; bodyBytes: number; bodySize: number; bodyHash: Hash }>;
  private readonly partOf = new Map<string, number>();
  private readonly buffer: number;
  readonly dir: string;

  constructor(dir: string, parts: number) {
    this.dir = dir;
    rmSync(dir, { recursive: true, force: true });
    // (It has the documents themselves.)
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.buffer = Math.min(MB, Math.floor(BUFFERS / parts));
    this.parts = Array.from({ length: parts }, () => ({ lines: [], bytes: 0, docs: 0, size: 0, hash: createHash("sha256"), bodies: [], bodyBytes: 0, bodySize: 0, bodyHash: createHash("sha256") }));
  }

  add(d: Omit<PlannedDoc, "bodies">, bodies: readonly OutBody[]): void {
    let n = this.partOf.get(d.shard);
    if (n === undefined) this.partOf.set(d.shard, (n = shardHash(d.shard) % this.parts.length));
    const p = this.parts[n]!;
    const refs: BodyRef[] = [];
    for (const b of bodies) {
      const data = b.content() as Uint8Array;
      refs.push([b.id, b.size, b.text ? 1 : 0, p.bodySize + p.bodyBytes]);
      p.bodies.push(data);
      p.bodyBytes += data.byteLength;
    }
    const head: Head = [d.shard, d.table, d.ct, d.id, d.line];
    if (refs.length) head.push(refs);
    // (JSON text has no tab and no line feed of its own.)
    const text = `${JSON.stringify(head)}\t${d.json}\n`;
    p.lines.push(text);
    p.bytes += text.length;
    p.docs++;
    if (p.bytes >= this.buffer || p.bodyBytes >= this.buffer) this.write(n);
  }

  private write(n: number): void {
    const p = this.parts[n]!;
    if (p.bodyBytes) {
      for (const b of p.bodies) {
        appendFileSync(join(this.dir, `${n}.bodies`), b);
        p.bodyHash.update(b);
      }
      p.bodySize += p.bodyBytes;
      [p.bodies, p.bodyBytes] = [[], 0];
    }
    if (!p.lines.length) return;
    const b = Buffer.from(p.lines.join(""));
    appendFileSync(join(this.dir, String(n)), b);
    p.hash.update(b);
    p.size += b.length;
    [p.lines, p.bytes] = [[], 0];
  }

  /** Every part is on disk. (Its name is with `endPlan`.) */
  finish(): PlanPart[] {
    return this.parts.map((p, n) => {
      this.write(n);
      if (p.size) syncFile(join(this.dir, String(n)));
      if (p.bodySize) syncFile(join(this.dir, `${n}.bodies`));
      return { docs: p.docs, size: p.size, sha256: p.hash.digest("hex"), bodies: p.bodySize, bodiesSha256: p.bodyHash.digest("hex") };
    });
  }
}

/** null: there is no such file. */
export async function hashFile(path: string): Promise<string | null> {
  const hash = createHash("sha256");
  try {
    for await (const b of createReadStream(path, { highWaterMark: MB })) hash.update(b as Buffer);
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return null;
    throw e;
  }
  return hash.digest("hex");
}

/** The files that documents name, with the shards that name them. The SHA-256 of what it wrote. */
export function writeRefs(dir: string, refs: ReadonlyMap<string, ReadonlySet<string>>): string {
  const hash = createHash("sha256");
  const path = join(dir, "refs.jsonl");
  writeFileSync(path, "");
  let some: string[] = [];
  const write = () => {
    const text = some.join("");
    appendFileSync(path, text);
    hash.update(text);
    some = [];
  };
  for (const [id, shards] of refs) if (some.push(`${JSON.stringify([id, ...shards])}\n`) >= 10_000) write();
  write();
  syncFile(path);
  return hash.digest("hex");
}

export async function readRefs(dir: string, sha256: string): Promise<Map<string, Set<string>>> {
  const path = join(dir, "refs.jsonl");
  const out = new Map<string, Set<string>>();
  const hash = createHash("sha256");
  try {
    for await (const line of linesOf(path, MB)) {
      hash.update(line).update("\n");
      const [id, ...shards] = JSON.parse(line.toString("utf8")) as [string, ...string[]];
      out.set(id, new Set(shards));
    }
  } catch {
    throw damaged(path);
  }
  if (hash.digest("hex") !== sha256) throw damaged(path);
  return out;
}

const damaged = (path: string) => new Error(`${path}, a part of this import's plan, is damaged. Nothing of it was sent now. Run the import again with --fresh: every document is then sent again, over what the app changed since`);

/** The plan is whole from here on: what `meta` says is on disk before `plan.json` is. */
export function endPlan(dir: string, meta: object): void {
  syncFolder(dir);
  replaceFile(join(dir, "plan.json"), JSON.stringify(meta));
}

type Key = Pick<PlannedDoc, "shard" | "table" | "ct" | "id" | "line">;
const compare = (a: Key, b: Key): number =>
  a.shard !== b.shard ? (a.shard < b.shard ? -1 : 1) : a.table - b.table || (a.ct ?? -Infinity) - (b.ct ?? -Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : a.line - b.line);

/** (A generator: the file is opened when its reader starts, so that an error of it has someone to go to.) */
async function* linesOf(path: string, highWaterMark: number): AsyncGenerator<Buffer> {
  yield* splitLines(createReadStream(path, { highWaterMark }) as AsyncIterable<Buffer>);
}

const headOf = (line: Buffer): Head => JSON.parse(line.toString("utf8", 0, line.indexOf(9))) as Head;
const keyOf = (line: Buffer): Key => {
  const [shard, table, ct, id, n] = headOf(line);
  return { shard, table, ct, id, line: n };
};

function readBody(path: string, at: number, size: number): Uint8Array {
  const b = Buffer.alloc(size);
  const fd = openSync(path, "r");
  try {
    for (let got = 0; got < size; ) {
      const n = readSync(fd, b, got, size - got, at + got);
      if (!n) throw new Error(`${path} is shorter than this import's plan says`);
      got += n;
    }
  } finally {
    closeSync(fd);
  }
  return new Uint8Array(b.buffer, b.byteOffset, size);
}

/** Lines as `compare` has their documents, from lists that are. */
async function* merged(lists: Array<AsyncIterator<Buffer>>): AsyncGenerator<Buffer> {
  // A heap of the first of each.
  const heap: Array<{ key: Key; line: Buffer; from: AsyncIterator<Buffer> }> = [];
  const down = (i: number) => {
    for (;;) {
      let m = i;
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < heap.length && compare(heap[c]!.key, heap[m]!.key) < 0) m = c;
      if (m === i) return;
      [heap[i], heap[m]] = [heap[m]!, heap[i]!];
      i = m;
    }
  };
  try {
    for (const from of lists) {
      const x = await from.next();
      if (!x.done) heap.push({ key: keyOf(x.value), line: x.value, from });
    }
    for (let i = heap.length >> 1; i >= 0; i--) down(i);
    while (heap.length) {
      const top = heap[0]!;
      yield top.line;
      const x = await top.from.next();
      if (x.done) {
        const last = heap.pop()!;
        if (heap.length) heap[0] = last;
      } else (top.line = x.value), (top.key = keyOf(x.value));
      down(0);
    }
  } finally {
    // (A reader that ends early leaves none of their files open.)
    for (const from of lists) await from.return?.();
  }
}

/** A part whose documents are in order: by shard, table, `_creationTime` and `_id`. */
export type SortedPart = {
  /** What it takes of memory until `close`. */
  held: number;
  docs(): AsyncIterable<PlannedDoc>;
  close(): void;
};

const SORTED = ".sorted-";

/** Takes away the pieces that a run left which was stopped while it sorted. */
export function dropPieces(dir: string): void {
  for (const f of readdirSync(dir)) if (f.includes(SORTED)) rmSync(join(dir, f), { force: true });
}

/** Of parts that are open, with what is kept for the next ones. */
export const PART_MEMORY = 192 * MB;

/**
 * The memory of parts that were read, for the next ones. A new buffer for each part is garbage of 16 MB that nothing collects in time: the
 * process then has twice what its parts are. A buffer goes to a part of its own size only, so what a part holds is what `room` says of it.
 */
export class Buffers {
  private readonly spare: Buffer[] = [];
  private readonly most: number;
  /** Of all buffers, taken or spare. More than `most` only while what is taken alone is more. */
  bytes = 0;
  constructor(most: number) {
    this.most = most;
  }

  /** The sizes that there are: whole MB, and four steps between a power of two and the next one. */
  static room(size: number): number {
    const step = Math.max(MB, 2 ** Math.floor(Math.log2(Math.max(size - 1, 1))) / 4);
    return Math.max(1, Math.ceil(size / step)) * step;
  }

  take(size: number): Buffer {
    const room = Buffers.room(size);
    const at = this.spare.findIndex((b) => b.length === room);
    if (at >= 0) return this.spare.splice(at, 1)[0]!;
    while (this.spare.length && this.bytes + room > this.most) this.bytes -= this.spare.shift()!.length;
    this.bytes += room;
    return Buffer.allocUnsafeSlow(room);
  }

  give(b: Buffer): void {
    this.spare.push(b);
  }

  /** The spare ones go. */
  drop(): void {
    for (const b of this.spare.splice(0)) this.bytes -= b.length;
  }
}

const buffers = new Buffers(PART_MEMORY);

/** No part is read any more. */
export const dropSpare = (): void => buffers.drop();

/** What `sortPart` takes of memory for a part while it sorts. */
export const sortCost = (part: PlanPart, most = SORT_BYTES): number => (part.size > most ? most : part.docs ? Buffers.room(part.size) : 0);

/** Fills `all` with the part. Where each of its lines begins and ends, in order: the keys go. */
function readSorted(path: string, part: PlanPart, all: Buffer): Float64Array {
  const fd = openSync(path, "r");
  try {
    for (let at = 0, n; at < part.size; at += n) if (!(n = readSync(fd, all, at, part.size - at, at))) throw damaged(path);
  } finally {
    closeSync(fd);
  }
  if (createHash("sha256").update(all).digest("hex") !== part.sha256) throw damaged(path);
  const found: Array<Key & { from: number; to: number }> = [];
  for (let from = 0, to; (to = all.indexOf(10, from)) >= 0; from = to + 1) found.push({ ...keyOf(all.subarray(from, to)), from, to });
  const order = new Float64Array(found.length * 2);
  for (const [i, x] of found.sort(compare).entries()) (order[2 * i] = x.from), (order[2 * i + 1] = x.to);
  return order;
}

/**
 * Part `n` of a plan, sorted. One larger than `most` is sorted in pieces, in files in `scratch` until `close`, and merged as it is read. A
 * part that is not what `plan.json` says it is throws.
 */
export async function sortPart(dir: string, n: number, part: PlanPart, most = SORT_BYTES, scratch = dir): Promise<SortedPart> {
  const path = join(dir, String(n));
  const sizeOf = (p: string) => {
    try {
      return statSync(p).size;
    } catch {
      return -1;
    }
  };
  if (!part.docs) return { held: 0, docs: async function* () {}, close() {} };
  if (sizeOf(path) !== part.size || (part.bodies && sizeOf(`${path}.bodies`) !== part.bodies)) throw damaged(path);
  if (part.bodies && (await hashFile(`${path}.bodies`)) !== part.bodiesSha256) throw damaged(`${path}.bodies`);
  const parse = (line: Buffer): PlannedDoc => {
    const tab = line.indexOf(9);
    const [shard, table, ct, id, at, refs] = JSON.parse(line.toString("utf8", 0, tab)) as Head;
    return {
      shard, table, ct, id, line: at, json: line.toString("utf8", tab + 1),
      bodies: (refs ?? []).map(([body, size, text, from]) => ({ id: body, size, text: text === 1, table: null, createdAt: 0, content: () => readBody(`${path}.bodies`, from, size) })),
    };
  };
  if (part.size <= most) {
    // (Its reader may hold a closed part while it waits for the next one: nothing but this names the buffer, and `close` takes it away.)
    let memory: Buffer | null = buffers.take(part.size);
    const held = memory.length;
    const close = () => {
      if (memory) buffers.give(memory);
      memory = null;
    };
    try {
      const order = readSorted(path, part, memory.subarray(0, part.size));
      return {
        held,
        docs: async function* () {
          for (let i = 0; i < order.length; i += 2) {
            if (!memory) throw new Error(`${path} was closed while it was read`);
            yield parse(memory.subarray(order[i], order[i + 1]));
          }
        },
        close,
      };
    } catch (e) {
      close();
      throw e;
    }
  }
  const hash = createHash("sha256");
  const pieces: string[] = [];
  // (Of this call alone.)
  const name = join(scratch, `${n}${SORTED}${randomBytes(4).toString("hex")}`);
  const close = () => {
    for (const p of pieces) rmSync(p, { force: true });
  };
  try {
    let some: Array<Key & { text: Buffer }> = [];
    let bytes = 0;
    const piece = () => {
      const p = `${name}-${pieces.length}`;
      pieces.push(p);
      writeFileSync(p, "");
      some.sort(compare);
      const end = Buffer.from("\n");
      for (let i = 0; i < some.length; i += 10_000) appendFileSync(p, Buffer.concat(some.slice(i, i + 10_000).flatMap((x) => [x.text, end])));
      [some, bytes] = [[], 0];
    };
    for await (const line of linesOf(path, MB)) {
      hash.update(line).update("\n");
      some.push({ ...keyOf(line), text: line });
      bytes += line.length + 1;
      if (bytes >= most) piece();
    }
    if (some.length) piece();
    if (hash.digest("hex") !== part.sha256) throw damaged(path);
  } catch (e) {
    close();
    // (A line that is no JSON, before the hash could tell.)
    throw e instanceof SyntaxError ? damaged(path) : e;
  }
  return {
    held: Math.min(pieces.length * MB, most),
    docs: async function* () {
      for await (const line of merged(pieces.map((p) => linesOf(p, MB / 16)))) yield parse(line);
    },
    close,
  };
}

/** `plan.json` of the folder, or null: no whole plan. */
export function readPlan<T>(dir: string): T | null {
  let text: string;
  try {
    text = readFileSync(join(dir, "plan.json"), "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return null;
    throw e;
  }
  return JSON.parse(text) as T;
}
