// The zip an XLSX is: its index (the central directory, at the end) and its parts, read by their place in the file. A part is
// inflated as it is asked for: `zlib`'s stream waits for its reader, which `DecompressionStream` does not in workerd.
import { pipeline, Readable } from "node:stream";
import { crc32, createInflateRaw } from "node:zlib";
import { invalid, tooLarge, unsupported } from "./errors.ts";

/**
 * What is read: `ctx.storage.open(id)`, or anything that answers a part of itself. It must not change while it is read: each part
 * is read twice, once to check it and once for its rows, and the second is held only to the part's length and checksum, at its
 * end. (What `ctx.storage.open` answers fails if its file is replaced.)
 */
export interface XlsxSource {
  readonly size: number;
  /** `length` bytes from `offset`, always inside the file. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface Part {
  readonly name: string;
  readonly method: number;
  readonly crc: number;
  /** Packed, and as the index declares it. */
  readonly packed: number;
  readonly size: number;
  /** Its local header, and where the next part or the index begins. */
  readonly at: number;
  readonly end: number;
}

const READ = 4 << 20;
const MAX_INDEX = 8 << 20;
const TAIL = 22 + 0xffff;
const utf8 = new TextDecoder();
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

const from = (data: Uint8Array | Blob): XlsxSource => ({
  size: data instanceof Uint8Array ? data.byteLength : data.size,
  read: async (offset, length) => (data instanceof Uint8Array ? data.subarray(offset, offset + length) : new Uint8Array(await data.slice(offset, offset + length).arrayBuffer())),
});

export const ended = () => new Error("readXlsx: a sheet can be read until its loop goes on to the next one, or ends");

/** The parts of a zip by name, in lower case and with `/` (the names of a package do not differ by case). */
export class Zip {
  readonly parts = new Map<string, Part>();
  /** The streams that are open (`close`). */
  private readonly open = new Set<Readable>();
  private closed = false;
  private constructor(private readonly source: XlsxSource, private readonly piece: number | undefined) {}

  /** `piece` (tests): packed and unpacked bytes go on in pieces of so many. */
  static async read(data: XlsxSource | Uint8Array | Blob, maxParts: number, piece?: number): Promise<Zip> {
    const zip = new Zip(data instanceof Uint8Array || data instanceof Blob ? from(data) : data, piece);
    await zip.index(maxParts);
    return zip;
  }

  /** How many parts are being inflated. */
  get reading(): number {
    return this.open.size;
  }

  /** What is being read is freed, and whoever reads it is told so. */
  release(): void {
    for (const s of this.open) s.destroy();
    this.open.clear();
  }
  /** Nothing of it is read any more. */
  close(): void {
    this.closed = true;
    this.release();
  }

  private async bytes(offset: number, length: number): Promise<Uint8Array> {
    const b = await this.source.read(offset, length);
    if (b.byteLength !== length) throw new Error(`readXlsx: the source answered ${b.byteLength} bytes for read(${offset}, ${length})`);
    return b;
  }

  private async index(maxParts: number): Promise<void> {
    const { size } = this.source;
    if (size < 22) throw invalid("it is not a zip");
    const head = view(await this.bytes(0, 8));
    if (head.getUint32(0) === 0xd0cf11e0) throw unsupported(await this.old());
    if (head.getUint16(0) !== 0x504b) throw invalid("it is not a zip");

    const start = Math.max(0, size - TAIL);
    const tail = await this.bytes(start, size - start);
    const t = view(tail);
    let e = tail.length - 22;
    while (e >= 0 && !(t.getUint32(e, true) === 0x06054b50 && e + 22 + t.getUint16(e + 20, true) <= tail.length)) e--;
    if (e < 0) throw invalid("it is cut short, or is not a zip");
    let [disk, count, length, at] = [t.getUint16(e + 4, true) | t.getUint16(e + 6, true), t.getUint16(e + 10, true), t.getUint32(e + 12, true), t.getUint32(e + 16, true)];
    let limit = start + e;
    if (count === 0xffff || length === 0xffffffff || at === 0xffffffff) {
      // Zip64: a second end record, found by the 20 bytes before this one.
      if (e < 20 || t.getUint32(e - 20, true) !== 0x07064b50) throw invalid("its index is damaged");
      const where = Number(t.getBigUint64(e - 12, true));
      if (where + 56 > start + e - 20) throw invalid("its index is damaged");
      const r = view(await this.bytes(where, 56));
      if (r.getUint32(0, true) !== 0x06064b50) throw invalid("its index is damaged");
      [disk, count, length, at] = [r.getUint32(16, true) | r.getUint32(20, true), Number(r.getBigUint64(32, true)), Number(r.getBigUint64(40, true)), Number(r.getBigUint64(48, true))];
      limit = where;
    }
    if (disk) throw unsupported("a zip in several disks");
    if (count > maxParts) throw tooLarge("parts", maxParts);
    if (length > MAX_INDEX) throw tooLarge("index", MAX_INDEX);
    if (at + length > limit) throw invalid("its index is damaged");
    this.list(at >= start ? tail.subarray(at - start, at - start + length) : await this.bytes(at, length), count, at);
  }

  private list(index: Uint8Array, count: number, end: number): void {
    const d = view(index);
    const found: Array<Omit<Part, "end">> = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > index.length || d.getUint32(p, true) !== 0x02014b50) throw invalid("its index is damaged");
      const [flags, named, extra, comment] = [d.getUint16(p + 8, true), d.getUint16(p + 28, true), d.getUint16(p + 30, true), d.getUint16(p + 32, true)];
      const next = p + 46 + named + extra + comment;
      if (next > index.length) throw invalid("its index is damaged");
      const name = utf8.decode(index.subarray(p + 46, p + 46 + named)).replaceAll("\\", "/");
      if (flags & 1) throw unsupported("a zip with a password");
      let [packed, size, at] = [d.getUint32(p + 20, true), d.getUint32(p + 24, true), d.getUint32(p + 42, true)];
      // Zip64: the field that says 2^32 - 1 has its value here, in this order.
      for (let x = p + 46 + named, stop = x + extra; x + 4 <= stop; x += 4 + d.getUint16(x + 2, true)) {
        if (d.getUint16(x, true) !== 1) continue;
        let f = x + 4;
        const long = () => {
          if (f + 8 > Math.min(stop, x + 4 + d.getUint16(x + 2, true))) throw invalid("its index is damaged");
          return Number(d.getBigUint64((f += 8) - 8, true));
        };
        if (size === 0xffffffff) size = long();
        if (packed === 0xffffffff) packed = long();
        if (at === 0xffffffff) at = long();
        break;
      }
      found.push({ name, method: d.getUint16(p + 10, true), crc: d.getUint32(p + 16, true), packed, size, at });
      p = next;
    }
    if (p !== index.length) throw invalid("its index is damaged");
    // Each has bytes of its own: many over the same ones would inflate to far more than the file.
    found.sort((a, b) => a.at - b.at);
    found.forEach((f, i) => {
      const next = found[i + 1]?.at ?? end;
      if (f.at + 30 + f.packed > next) throw invalid("two of its parts overlap", f.name);
      const key = f.name.toLowerCase();
      if (this.parts.has(key)) throw invalid("two of its parts have one name", f.name);
      this.parts.set(key, { ...f, end: next });
    });
  }

  /** What an old Office container holds (its first bytes are the same): its directory names the streams. */
  private async old(): Promise<string> {
    if (this.source.size < 512) return "xls";
    const h = view(await this.bytes(0, 512));
    const at = (h.getUint32(48, true) + 1) * 2 ** Math.min(h.getUint16(30, true), 12);
    const directory = at < this.source.size ? await this.bytes(at, Math.min(4096, this.source.size - at)) : new Uint8Array(0);
    return new TextDecoder("utf-16le").decode(directory.subarray(0, directory.length & ~1)).includes("EncryptedPackage") ? "xlsx with a password" : "xls";
  }

  /** The part's bytes as it says they are: their number and checksum are held at the end, and never one byte more. */
  async *content(part: Part): AsyncGenerator<Uint8Array, void, void> {
    if (part.method !== 0 && part.method !== 8) throw unsupported(`a zip packed by method ${part.method}`);
    // An error of the source (the file was deleted meanwhile) is not the file's.
    let failed: { error: unknown } | undefined;
    const bytes = this.packed(part, (error) => (failed = { error }));
    let from: AsyncIterable<Uint8Array> = bytes;
    let stream: Readable | undefined;
    if (part.method === 8) {
      stream = pipeline(Readable.from(bytes, { highWaterMark: 1 }), createInflateRaw({ chunkSize: 1 << 16 }), () => undefined);
      this.open.add(stream);
      from = stream as AsyncIterable<Uint8Array>;
    }
    let [size, crc] = [0, 0];
    try {
      for await (const b of from) {
        size += b.byteLength;
        if (size > part.size) throw invalid("a part is larger than it says", part.name);
        crc = crc32(b, crc);
        yield* this.cut(b);
      }
    } catch (e) {
      if (this.closed || (stream && !this.open.has(stream))) throw ended();
      if (failed) throw failed.error;
      throw (e as { code?: unknown })?.code !== undefined && /^(?:Z_|ERR_(?:STREAM|_)|ERR_BUFFER)/.test(String((e as { code: unknown }).code)) ? invalid("a part is damaged", part.name) : e;
    } finally {
      if (stream) {
        stream.destroy();
        this.open.delete(stream);
      }
    }
    if (size !== part.size || crc !== part.crc) throw invalid("a part is damaged", part.name);
  }

  private *cut(b: Uint8Array): Generator<Uint8Array, void, void> {
    if (!this.piece) yield b;
    else for (let i = 0; i < b.length; i += this.piece) yield b.subarray(i, i + this.piece);
  }

  private async *packed(part: Part, failed: (e: unknown) => void): AsyncGenerator<Uint8Array, void, void> {
    try {
      let at = part.at;
      let left = -1;
      while (left) {
        const b = await this.bytes(at, left < 0 ? Math.min(READ, part.end - at) : Math.min(READ, left));
        at += b.length;
        let data = b;
        if (left < 0) {
          const h = view(b);
          const skip = b.length < 30 || h.getUint32(0, true) !== 0x04034b50 ? Infinity : 30 + h.getUint16(26, true) + h.getUint16(28, true);
          if (part.at + skip + part.packed > part.end) throw invalid("a part is damaged", part.name);
          // (A header is far shorter than a read.)
          data = b.subarray(skip, skip + part.packed);
          left = part.packed;
        }
        left -= data.length;
        if (data.length) yield* this.cut(data);
      }
    } catch (e) {
      failed(e);
      throw e;
    }
  }
}
