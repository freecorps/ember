/**
 * Encrypted files (`files.ts`, PR 8): the sealed format, its attacks (truncation, reordering, cross-file swaps, a
 * dropped final chunk, flipped bits), streaming both ways, range reads, thumbnails and the multipart upload against a
 * fake storage protocol. Node and workerd (vitest.workerd.config.ts). The real R2 runs are test/workerd/files.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  decryptFileStream,
  E2EE_FILE_CONTENT_TYPE,
  FILE_HEADER_LENGTH,
  fileRange,
  fileRef,
  makeThumbnail,
  openFileBytes,
  readFileRange,
  sealedFileFormat,
  sealedFileSize,
  sealFileBytes,
  sealFileStream,
  uploadEncryptedFile,
  type E2eeFileRef,
  type EncryptedFilesClient,
} from "../src/files.ts";
import { hex, sha256 } from "../src/crypto/index.ts";
import { rejectsWith } from "./helpers.ts";

const CHUNK = 1024;
const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7) & 0xff);

async function sealed(n: number, seed = 1) {
  const plain = bytes(n, seed);
  const s = await sealFileBytes(plain, { chunkSize: CHUNK });
  const ref = fileRef(s.file, { storageId: `_storage_${seed}`, sha256: s.sha256 }, { name: "a.bin", type: "application/x-test" });
  return { plain, sealed: s.sealed, ref };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const r = stream.getReader();
  for (;;) {
    const x = await r.read();
    if (x.done) break;
    parts.push(x.value);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

const pieces = (b: Uint8Array, size: number): ReadableStream<Uint8Array> => {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= b.length) return c.close();
      c.enqueue(b.slice(at, at + size));
      at += size;
    },
  });
};

/** The sealed object with chunk `i` (0-based) replaced, removed or moved. */
const chunkAt = (ref: E2eeFileRef, s: Uint8Array, i: number) => {
  const step = ref.chunk + 16;
  return s.slice(FILE_HEADER_LENGTH + i * step, FILE_HEADER_LENGTH + (i + 1) * step);
};

describe("sealed file format", () => {
  it("round-trips sizes around the chunk boundary (empty included), with the declared sealed size", async () => {
    for (const n of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 3 * CHUNK + 17]) {
      const s = await sealed(n, n);
      expect(s.sealed.length).toBe(sealedFileSize(n, CHUNK));
      expect(sealedFileFormat(s.sealed)).toBe("EMBERF2");
      expect(await openFileBytes(s.sealed, s.ref)).toEqual(s.plain);
      // The plaintext appears nowhere in the sealed object (beyond chance on tiny inputs).
      if (n >= 64) expect(hex(s.sealed).includes(hex(s.plain.subarray(0, 32)))).toBe(false);
    }
  });

  it("the default chunk is 1 MiB and the reference is a plain Ember value", async () => {
    const s = await sealFileBytes(bytes(10));
    expect(s.file.chunk).toBe(1 << 20);
    expect(s.sha256).toBe(hex(sha256(s.sealed)));
    expect(E2EE_FILE_CONTENT_TYPE).toBe("application/vnd.ember.e2ee-file");
  });

  it("refuses truncation, a dropped final chunk, reordering, a cross-file swap, a flipped bit and a wrong key", async () => {
    const a = await sealed(3 * CHUNK + 5, 1);
    const b = await sealed(3 * CHUNK + 5, 2);
    const fail = (s: Uint8Array, ref: E2eeFileRef = a.ref) => rejectsWith(openFileBytes(s, ref), "E2eeDecryptFailed", { stage: "file" });
    // The checks that do not depend on the object's SHA-256: every case also gets a matching `sha256` in the reference,
    // as a grantee colluding with the server could set, so the chunk framing alone must refuse it.
    const withSha = (s: Uint8Array): E2eeFileRef => ({ ...a.ref, sha256: hex(sha256(s)) });
    const cases: Uint8Array[] = [
      a.sealed.slice(0, a.sealed.length - 1), // truncated by a byte
      a.sealed.slice(0, FILE_HEADER_LENGTH + 3 * (CHUNK + 16)), // the final chunk dropped
      new Uint8Array([...a.sealed.subarray(0, FILE_HEADER_LENGTH), ...chunkAt(a.ref, a.sealed, 1), ...chunkAt(a.ref, a.sealed, 0), ...a.sealed.subarray(FILE_HEADER_LENGTH + 2 * (CHUNK + 16))]), // reordered
      new Uint8Array([...a.sealed.subarray(0, FILE_HEADER_LENGTH + CHUNK + 16), ...chunkAt(b.ref, b.sealed, 1), ...a.sealed.subarray(FILE_HEADER_LENGTH + 2 * (CHUNK + 16))]), // b's chunk in a
      new Uint8Array([...b.sealed.subarray(0, FILE_HEADER_LENGTH), ...a.sealed.subarray(FILE_HEADER_LENGTH)]), // b's header
      new Uint8Array([...a.sealed, ...new Uint8Array(16)]), // bytes after the end
    ];
    const flipped = new Uint8Array(a.sealed);
    flipped[FILE_HEADER_LENGTH + 2 * (CHUNK + 16) + 3]! ^= 1;
    cases.push(flipped);
    for (const c of cases) {
      await fail(c);
      await fail(c, withSha(c));
    }
    // Promoting the third chunk to "last" (dropping the real last one) fails even with a reference that claims that size.
    const short = a.sealed.slice(0, FILE_HEADER_LENGTH + 3 * (CHUNK + 16));
    await fail(short, { ...withSha(short), size: 3 * CHUNK });
    // The whole of b opened with a's reference (same sizes): another key and file id.
    await fail(b.sealed, { ...a.ref, sha256: b.ref.sha256 });
    // A reference whose SHA-256 is not the object's.
    await fail(a.sealed, { ...a.ref, sha256: b.ref.sha256 });
    // A wrong key, a wrong file id.
    await fail(a.sealed, { ...a.ref, key: b.ref.key });
    await fail(a.sealed, { ...a.ref, fid: b.ref.fid });
    expect(await openFileBytes(a.sealed, a.ref)).toEqual(a.plain);
  });

  it("checks the reference's shape", async () => {
    const a = await sealed(10);
    await rejectsWith(openFileBytes(a.sealed, { ...a.ref, key: new Uint8Array(31) }), "E2eeInvalidInput", { what: "key" });
    await rejectsWith(openFileBytes(a.sealed, { ...a.ref, sha256: "x" }), "E2eeInvalidInput", { what: "file" });
    await rejectsWith(openFileBytes(a.sealed, { ...a.ref, chunk: 10 }), "E2eeInvalidInput", { what: "file", reason: "range" });
    await rejectsWith(openFileBytes(a.sealed, { ...a.ref, v: 2 } as unknown as E2eeFileRef), "E2eeInvalidInput", { what: "file" });
  });
});

describe("streaming", () => {
  it("seals a stream chunk by chunk and decrypts a stream cut anywhere", async () => {
    const plain = bytes(5 * CHUNK + 333, 9);
    const s = sealFileStream(pieces(plain, 777), { size: plain.length, chunkSize: CHUNK });
    const sealedBytes = await readAll(s.stream);
    const sha = await s.sha256;
    expect(sha).toBe(hex(sha256(sealedBytes)));
    expect(sealedBytes.length).toBe(s.file.sealedSize);
    const ref = fileRef(s.file, { storageId: "_storage_s", sha256: sha });
    for (const cut of [1, 13, CHUNK + 16, 4096, sealedBytes.length]) expect(await readAll(decryptFileStream(pieces(sealedBytes, cut), ref))).toEqual(plain);
  });

  it("a stream that gives more or fewer bytes than declared is refused", async () => {
    const plain = bytes(3000);
    await rejectsWith(readAll(sealFileStream(pieces(plain, 100), { size: 2999, chunkSize: CHUNK }).stream), "E2eeInvalidInput", { what: "file", reason: "length" });
    await rejectsWith(readAll(sealFileStream(pieces(plain, 100), { size: 3001, chunkSize: CHUNK }).stream), "E2eeInvalidInput", { what: "file", reason: "length" });
    await rejectsWith(() => sealFileStream(pieces(plain, 100), { chunkSize: CHUNK }), "E2eeInvalidInput", { what: "file", reason: "length" });
  });

  it("decrypting errors on a truncated, extended or swapped stream, and on the SHA-256 at the end", async () => {
    const a = await sealed(4 * CHUNK, 3);
    const b = await sealed(4 * CHUNK, 4);
    const bad = async (s: Uint8Array, ref = a.ref) => rejectsWith(readAll(decryptFileStream(pieces(s, 500), ref)), "E2eeDecryptFailed", { stage: "file" });
    await bad(a.sealed.slice(0, -1));
    await bad(new Uint8Array([...a.sealed, 0]));
    await bad(new Uint8Array([...a.sealed.subarray(0, FILE_HEADER_LENGTH), ...b.sealed.subarray(FILE_HEADER_LENGTH)]));
    await bad(a.sealed, { ...a.ref, sha256: b.ref.sha256 });
  });
});

describe("range reads", () => {
  it("reads any range by fetching only the chunks that cover it", async () => {
    const a = await sealed(7 * CHUNK + 100, 5);
    const fetched: Array<[number, number]> = [];
    const fetchBytes = async (from: number, to: number) => (fetched.push([from, to]), a.sealed.slice(from, to));
    for (const [s, e] of [[0, 0], [0, 1], [CHUNK - 1, CHUNK + 1], [3 * CHUNK + 5, 3 * CHUNK + 9], [7 * CHUNK, 7 * CHUNK + 100], [0, 7 * CHUNK + 100], [2 * CHUNK, 5 * CHUNK]] as const) {
      fetched.length = 0;
      expect(await readFileRange(a.ref, s, e, fetchBytes)).toEqual(a.plain.slice(s, e));
      const r = fileRange(a.ref, s, e);
      expect(fetched).toEqual([[r.from, r.to]]);
      expect(r.to - r.from).toBe((r.last - r.first + 1) * (CHUNK + 16) - (r.last === 7 ? CHUNK - 100 : 0));
    }
  });

  it("a range answered with other bytes (another position, another file, cut short) is refused", async () => {
    const a = await sealed(4 * CHUNK, 6);
    const b = await sealed(4 * CHUNK, 7);
    const r = fileRange(a.ref, 2 * CHUNK, 2 * CHUNK + 10);
    await rejectsWith(readFileRange(a.ref, 2 * CHUNK, 2 * CHUNK + 10, async () => a.sealed.slice(r.from - (CHUNK + 16), r.to - (CHUNK + 16))), "E2eeDecryptFailed", { stage: "file" });
    await rejectsWith(readFileRange(a.ref, 2 * CHUNK, 2 * CHUNK + 10, async () => b.sealed.slice(r.from, r.to)), "E2eeDecryptFailed", { stage: "file" });
    await rejectsWith(readFileRange(a.ref, 2 * CHUNK, 2 * CHUNK + 10, async () => a.sealed.slice(r.from, r.to - 1)), "E2eeDecryptFailed", { stage: "file" });
    await rejectsWith(readFileRange(a.ref, 5, 4, async () => new Uint8Array()), "E2eeInvalidInput", { what: "range" });
    await rejectsWith(readFileRange(a.ref, 0, 4 * CHUNK + 1, async () => new Uint8Array()), "E2eeInvalidInput", { what: "range" });
  });
});

describe("thumbnails (made on the client)", () => {
  /** A canvas that "encodes" to `bytesPer(w, h)` bytes. */
  const platform = (bytesPer: (w: number, h: number, q: number) => number) => ({
    createImageBitmap: async (b: Blob) => {
      const [w, h] = (await b.text()).split("x").map(Number);
      return { width: w!, height: h! };
    },
    canvas: (w: number, h: number) => ({ getContext: () => ({ drawImage() {} }), convertToBlob: async (o: { type: string; quality?: number }) => new Blob([new Uint8Array(bytesPer(w, h, o.quality ?? 1))], { type: o.type }) }),
  });

  it("scales to fit, keeps the ratio, and shrinks until it fits 64 KiB", async () => {
    const t = await makeThumbnail(new Blob(["4000x2000"]), { platform: platform(() => 1000) });
    expect([t.width, t.height, t.type, t.data.length]).toEqual([320, 160, "image/webp", 1000]);
    const big = await makeThumbnail(new Blob(["4000x2000"]), { platform: platform((w, h, q) => Math.round(w * h * q * 4)) });
    expect(big.data.length).toBeLessThanOrEqual(64 * 1024);
    expect(big.width).toBeLessThan(320);
  });

  it("without a platform it says so; an image it cannot decode is an input error", async () => {
    await rejectsWith(makeThumbnail(new Blob(["x"]), {}), "E2eeUnsupported", { what: "thumbnail" });
    await rejectsWith(makeThumbnail(new Blob(["x"]), { platform: { ...platform(() => 1), createImageBitmap: async () => Promise.reject(new Error("bad")) } }), "E2eeInvalidInput", { what: "thumbnail" });
  });
});

/** The storage protocol of the runtime, in memory (a ticket, `/api/storage/multipart` create/parts/complete/abort). */
function fakeStorage(o: { partSize: number; failPart?: number } = { partSize: 4096 }) {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Map<number, Uint8Array>>();
  const calls: string[] = [];
  let failed = 0;
  let peak = 0;
  let open = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/storage/multipart") {
      const b = JSON.parse(String(init!.body)) as { op: string; uploadId?: string; partNumbers?: number[]; parts?: Array<{ partNumber: number; etag: string }>; storageId: string };
      calls.push(b.op);
      if (b.op === "create") {
        uploads.set("up1", new Map());
        return Response.json({ uploadId: "up1", partSize: o.partSize, partUrls: (b.partNumbers ?? []).map((n) => ({ partNumber: n, url: `/part?n=${n}` })) });
      }
      if (b.op === "parts") return Response.json({ parts: (b.partNumbers ?? []).map((n) => ({ partNumber: n, url: `/part?n=${n}` })) });
      if (b.op === "complete") {
        const parts = uploads.get(b.uploadId!)!;
        const all = new Uint8Array([...b.parts!].flatMap((p) => [...parts.get(p.partNumber)!]));
        objects.set(b.storageId, all);
        return Response.json({ file: { storageId: b.storageId, sha256: hex(sha256(all)), size: all.length } });
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/part") {
      const n = Number(url.searchParams.get("n"));
      open++;
      peak = Math.max(peak, open);
      await new Promise((r) => setTimeout(r, 1));
      open--;
      if (o.failPart === n && failed++ < 1) return new Response("busy", { status: 503 });
      uploads.get("up1")!.set(n, new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: 200, headers: { etag: `"e${n}"` } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const client: EncryptedFilesClient & { tickets: unknown[] } = {
    tickets: [],
    mutation: (async (_fn: unknown, args: unknown) => {
      client.tickets.push(args);
      return { storageId: "_storage_m", token: "t", shard: "global:main", multipart: { partSize: o.partSize } };
    }) as never,
    files: {
      url: (p: string) => `http://ember.test${p}`,
      upload: async (data: Uint8Array | Blob, opts?: Record<string, unknown>) => {
        const b = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
        objects.set("_storage_small", b);
        client.tickets.push(opts);
        return { storageId: "_storage_small", sha256: hex(sha256(b)) };
      },
    },
  };
  return { client, fetchImpl, objects, calls, peak: () => peak };
}

describe("uploadEncryptedFile", () => {
  it("small files go through client.files.upload, sealed, with no name or type in clear", async () => {
    const f = fakeStorage();
    const plain = bytes(5000, 11);
    const ref = await uploadEncryptedFile(f.client, new Blob([plain], { type: "image/png" }), { name: "secret-plans.png", type: "image/png", chunkSize: CHUNK });
    const stored = f.objects.get("_storage_small")!;
    expect(f.client.tickets[0]).toMatchObject({ contentType: E2EE_FILE_CONTENT_TYPE, sha256: ref.sha256 });
    expect(JSON.stringify(f.client.tickets)).not.toContain("secret-plans");
    expect(await openFileBytes(stored, ref)).toEqual(plain);
    expect(ref).toMatchObject({ v: 1, id: "_storage_small", name: "secret-plans.png", type: "image/png", size: 5000 });
  });

  it("above the threshold: multipart from a stream, parts in flight bounded, a 503 part retried with the same bytes", async () => {
    const f = fakeStorage({ partSize: 4096, failPart: 3 });
    const plain = bytes(40 * CHUNK + 3, 12);
    const ref = await uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, concurrency: 2, fetch: f.fetchImpl });
    expect(f.client.tickets[0]).toMatchObject({ contentType: E2EE_FILE_CONTENT_TYPE, multipart: true, size: sealedFileSize(plain.length, CHUNK) });
    expect(f.calls[0]).toBe("create");
    expect(f.calls.at(-1)).toBe("complete");
    expect(f.peak()).toBeLessThanOrEqual(2);
    const stored = f.objects.get("_storage_m")!;
    expect(stored.length).toBe(sealedFileSize(plain.length, CHUNK));
    expect(await openFileBytes(stored, ref)).toEqual(plain);
  });
});
