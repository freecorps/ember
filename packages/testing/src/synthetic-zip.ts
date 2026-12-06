// A streaming ZIP writer in pure JS (no Node, no Cloudflare): stored entries (no compression) with data descriptors
// and ZIP64 records, so neither the entry sizes nor the archive size are bounded and nothing is buffered beyond one
// chunk. What `ember import ember` reads (packages/cli/src/zip.ts reads stored and deflated entries, ZIP64 included).
// The timestamps are fixed (1980-01-01): the same entries give the same bytes.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** Updates a running CRC-32 (start with 0) with `bytes`. */
export function crc32(crc: number, bytes: Uint8Array): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

const U16 = 0xffff;
const U32 = 0xffffffff;
// General purpose flags: 3 = sizes and CRC in a data descriptor, 11 = UTF-8 names.
const FLAGS = 0x0008 | 0x0800;
const VERSION = 45; // 4.5: ZIP64
const DOS_TIME = 0;
const DOS_DATE = 0x0021; // 1980-01-01

class Bytes {
  readonly buf: Uint8Array;
  private readonly view: DataView;
  private p = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
    this.view = new DataView(this.buf.buffer);
  }
  u16(x: number): this {
    this.view.setUint16(this.p, x, true);
    this.p += 2;
    return this;
  }
  u32(x: number): this {
    this.view.setUint32(this.p, x >>> 0, true);
    this.p += 4;
    return this;
  }
  u64(x: number): this {
    this.view.setUint32(this.p, x >>> 0, true);
    this.view.setUint32(this.p + 4, Math.floor(x / 4294967296) >>> 0, true);
    this.p += 8;
    return this;
  }
  bytes(b: Uint8Array): this {
    this.buf.set(b, this.p);
    this.p += b.length;
    return this;
  }
}

type Entry = { name: Uint8Array; offset: number; size: number; crc: number };

/**
 * Builds a ZIP as a sequence of byte chunks. `begin(name)` starts an entry, `write(bytes)` appends to it, `end()`
 * closes it (each returns the chunks to emit), `finish()` returns the central directory. One entry at a time.
 */
export class ZipStream {
  private readonly entries: Entry[] = [];
  private offset = 0;
  private open: Entry | undefined;
  private readonly enc = new TextEncoder();

  begin(name: string): Uint8Array {
    if (this.open) throw new Error(`zip: entry ${new TextDecoder().decode(this.open.name)} is still open`);
    const n = this.enc.encode(name);
    if (n.length > U16) throw new Error(`zip: entry name too long (${n.length} bytes)`);
    this.open = { name: n, offset: this.offset, size: 0, crc: 0 };
    // Local header: sizes in the data descriptor; a ZIP64 extra with zeros so readers expect 8-byte sizes there.
    const h = new Bytes(30 + n.length + 20)
      .u32(0x04034b50).u16(VERSION).u16(FLAGS).u16(0).u16(DOS_TIME).u16(DOS_DATE)
      .u32(0).u32(U32).u32(U32).u16(n.length).u16(20)
      .bytes(n)
      .u16(0x0001).u16(16).u64(0).u64(0);
    this.offset += h.buf.length;
    return h.buf;
  }

  write(bytes: Uint8Array): Uint8Array {
    const e = this.open;
    if (!e) throw new Error("zip: write() outside an entry");
    e.crc = crc32(e.crc, bytes);
    e.size += bytes.length;
    this.offset += bytes.length;
    return bytes;
  }

  end(): Uint8Array {
    const e = this.open;
    if (!e) throw new Error("zip: end() outside an entry");
    this.open = undefined;
    this.entries.push(e);
    const d = new Bytes(24).u32(0x08074b50).u32(e.crc).u64(e.size).u64(e.size);
    this.offset += d.buf.length;
    return d.buf;
  }

  finish(): Uint8Array {
    if (this.open) throw new Error("zip: finish() with an open entry");
    const cdOffset = this.offset;
    const parts: Uint8Array[] = [];
    let cdSize = 0;
    for (const e of this.entries) {
      const c = new Bytes(46 + e.name.length + 28)
        .u32(0x02014b50).u16(VERSION).u16(VERSION).u16(FLAGS).u16(0).u16(DOS_TIME).u16(DOS_DATE)
        .u32(e.crc).u32(U32).u32(U32).u16(e.name.length).u16(28).u16(0).u16(0).u16(0).u32(0).u32(U32)
        .bytes(e.name)
        .u16(0x0001).u16(24).u64(e.size).u64(e.size).u64(e.offset);
      parts.push(c.buf);
      cdSize += c.buf.length;
    }
    const zip64At = cdOffset + cdSize;
    const n = this.entries.length;
    const tail = new Bytes(56 + 20 + 22)
      // ZIP64 end of central directory record.
      .u32(0x06064b50).u64(44).u16(VERSION).u16(VERSION).u32(0).u32(0).u64(n).u64(n).u64(cdSize).u64(cdOffset)
      // ZIP64 end of central directory locator.
      .u32(0x07064b50).u32(0).u64(zip64At).u32(1)
      // End of central directory: every field in the ZIP64 record.
      .u32(0x06054b50).u16(0).u16(0).u16(U16).u16(U16).u32(U32).u32(U32).u16(0);
    parts.push(tail.buf);
    const out = new Uint8Array(cdSize + tail.buf.length);
    let p = 0;
    for (const x of parts) {
      out.set(x, p);
      p += x.length;
    }
    this.offset += out.length;
    return out;
  }
}
