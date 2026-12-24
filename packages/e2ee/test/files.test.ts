/**
 * Encrypted files (`files.ts`, PR 8): the sealed format, its attacks (truncation, reordering, cross-file swaps, a
 * dropped final chunk, flipped bits), streaming both ways, range reads, thumbnails and the multipart upload against a
 * fake storage protocol. Node and workerd (vitest.workerd.config.ts). The real R2 runs are test/workerd/files.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import {
  decryptFileStream,
  E2EE_FILE_CONTENT_TYPE,
  fetchFileRange,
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
import { EmberClient } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";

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

  it("cancelling the sealed stream while the source stalls cancels the source first (never hangs)", async () => {
    let cancelled = false;
    let given = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull(c) {
        if (given) return new Promise<void>(() => undefined);
        given = true;
        c.enqueue(bytes(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    const s = sealFileStream(stalled, { size: 5 * CHUNK, chunkSize: CHUNK });
    const r = s.stream.getReader();
    await r.read(); // the header
    const pending = r.read();
    await new Promise((res) => setTimeout(res, 10)); // the pull is now parked in the source's read()
    await r.cancel("stop");
    expect(cancelled).toBe(true);
    expect((await pending).done).toBe(true);
    await rejectsWith(s.sha256, "E2eeInvalidInput", { what: "file" });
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

// Security review of PR 8 (S2): `fetchFileRange` never buffers more than the span, whatever the server sends.
describe("fetchFileRange over a hostile server", () => {
  /** A body of `total` bytes (the sealed object first, then filler) that counts what was pulled and if it was cancelled. */
  const counted = (head: Uint8Array, total: number) => {
    const st = { pulled: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (st.pulled >= total) return c.close();
        const n = Math.min(64 * 1024, total - st.pulled);
        const chunk = new Uint8Array(n);
        if (st.pulled < head.length) chunk.set(head.subarray(st.pulled, Math.min(head.length, st.pulled + n)));
        st.pulled += n;
        c.enqueue(chunk);
      },
      cancel() {
        st.cancelled = true;
      },
    });
    return { st, body };
  };
  const BIG = 256 * 1024 * 1024;

  it("a 206 longer than the span is refused after reading at most one piece past it", async () => {
    const a = await sealed(5 * CHUNK, 21);
    const { st, body } = counted(a.sealed, BIG);
    const f = (async () => new Response(body, { status: 206 })) as unknown as typeof fetch;
    await rejectsWith(fetchFileRange("https://x/", a.ref, 0, 10, { fetch: f }), "E2eeInvalidInput", { what: "range" });
    expect(st.pulled).toBeLessThanOrEqual(2 * 64 * 1024);
    expect(st.cancelled).toBe(true);
  });

  it("a 200 that ignores Range is skipped to the span, read to its end and cancelled there", async () => {
    const a = await sealed(40 * CHUNK, 22);
    const { st, body } = counted(a.sealed, BIG);
    const f = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    expect(await fetchFileRange("https://x/", a.ref, 3 * CHUNK + 1, 3 * CHUNK + 50, { fetch: f })).toEqual(a.plain.slice(3 * CHUNK + 1, 3 * CHUNK + 50));
    expect(st.pulled).toBeLessThanOrEqual(4 * 64 * 1024);
    expect(st.cancelled).toBe(true);
  });

  it("a 206 with exactly the span that then stalls resolves (no signal), and the stalled body is cancelled", async () => {
    const a = await sealed(5 * CHUNK, 24);
    const r = fileRange(a.ref, 10, 20);
    let cancelled = false;
    const f = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(a.sealed.slice(r.from, r.to)); // the whole span, then nothing: never closed
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 206 },
      )) as unknown as typeof fetch;
    const stalled = Symbol("stalled");
    const got = await Promise.race([fetchFileRange("https://x/", a.ref, 10, 20, { fetch: f }), new Promise((res) => setTimeout(() => res(stalled), 2000))]);
    expect(got).toEqual(a.plain.slice(10, 20));
    expect(cancelled).toBe(true);
  });

  it("a 206 whose Content-Range names another span is refused; one that names the span is read", async () => {
    const a = await sealed(5 * CHUNK, 23);
    const r = fileRange(a.ref, CHUNK, CHUNK + 5);
    const with206 = (cr: string) => (async () => new Response(a.sealed.slice(r.from, r.to), { status: 206, headers: { "content-range": cr } })) as unknown as typeof fetch;
    await rejectsWith(fetchFileRange("https://x/", a.ref, CHUNK, CHUNK + 5, { fetch: with206(`bytes ${r.from + 1}-${r.to}/${a.sealed.length}`) }), "E2eeInvalidInput", { what: "range" });
    await rejectsWith(fetchFileRange("https://x/", a.ref, CHUNK, CHUNK + 5, { fetch: with206("bytes */99") }), "E2eeInvalidInput", { what: "range" });
    expect(await fetchFileRange("https://x/", a.ref, CHUNK, CHUNK + 5, { fetch: with206(`bytes ${r.from}-${r.to - 1}/${a.sealed.length}`) })).toEqual(a.plain.slice(CHUNK, CHUNK + 5));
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
function fakeStorage(o: { partSize: number; failPart?: number; busyPart?: number; rejectPart?: number; stallPart?: number; onPart?: (n: number) => void; ticket?: () => Promise<unknown> } = { partSize: 4096 }) {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, Map<number, Uint8Array>>();
  const calls: string[] = [];
  let failed = 0;
  let peak = 0;
  let open = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // As fetch does: an aborted signal rejects before anything is sent.
    if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted");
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
      o.onPart?.(n);
      if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted");
      if (o.rejectPart === n) return new Response("bad", { status: 400 });
      // A request that never answers unless its signal cancels it (as fetch does).
      if (o.stallPart === n) await new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted"))));
      open++;
      peak = Math.max(peak, open);
      await new Promise((r) => setTimeout(r, 1));
      open--;
      if (o.failPart === n && failed++ < 1) return new Response("busy", { status: 503 });
      if (o.busyPart === n) return new Response("busy", { status: 503 });
      uploads.get("up1")!.set(n, new Uint8Array(init!.body as Uint8Array));
      return new Response(null, { status: 200, headers: { etag: `"e${n}"` } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const client: EncryptedFilesClient & { tickets: unknown[] } = {
    tickets: [],
    mutation: (async (_fn: unknown, args: unknown) => {
      client.tickets.push(args);
      if (o.ticket) return o.ticket();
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
  const setPartSize = (n: number) => void (o.partSize = n);
  return { client, fetchImpl, objects, calls, peak: () => peak, setPartSize };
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

  it("follows no redirect with the upload's token or a part", async () => {
    const f = fakeStorage();
    const plain = bytes(10 * CHUNK, 12);
    const o = { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, partAttempts: 1 };
    const seen = new Map<string, unknown>();
    await uploadEncryptedFile(f.client, pieces(plain, 999), { ...o, fetch: ((url: string, i?: RequestInit) => (seen.set(new URL(url).pathname, i?.redirect), f.fetchImpl(url, i))) as typeof fetch });
    expect([...seen]).toEqual([["/api/storage/multipart", "manual"], ["/part", "manual"]]);
    const redirects = (async () => new Response(null, { status: 307, headers: { location: "https://elsewhere.test" } })) as unknown as typeof fetch;
    await rejectsWith(uploadEncryptedFile(f.client, pieces(plain, 999), { ...o, fetch: redirects }), "E2eeInvalidInput", { what: "upload" });
  });

  it("a fetch of the app's that sends to an address of its own is no redirect", async () => {
    const f = fakeStorage();
    const own = (async (input: string, init?: RequestInit) => Object.defineProperty(await f.fetchImpl(input, init), "url", { value: "https://proxy.test/" })) as typeof fetch;
    const plain = bytes(10 * CHUNK, 12);
    const ref = await uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: own });
    expect(await openFileBytes(f.objects.get("_storage_m")!, ref)).toEqual(plain);
  });

  // React Native's own `fetch` knows no `redirect`, and an app's may follow too: another address must not take the upload.
  it.each([
    ["the platform's, which followed", undefined, { url: "https://elsewhere.test/" }],
    ["the app's, which says that it did", true, { redirected: true }],
  ])("a fetch of %s: the upload fails, and nothing more is sent", async (_, own, says) => {
    const plain = bytes(10 * CHUNK, 12);
    for (const [path, calls] of [["/api/storage/multipart", ["create"]], ["/part", ["create", "/part", "abort"]]] as const) {
      const f = fakeStorage({ partSize: 1 << 20 });
      const seen: string[] = [];
      const follows = (async (input: string, init?: RequestInit) => {
        const at = new URL(input).pathname;
        const op = at === "/part" ? at : (JSON.parse(String(init!.body)) as { op: string }).op;
        seen.push(op);
        const res = await f.fetchImpl(input, init);
        return at === path && op !== "abort" ? Object.defineProperties(res, Object.fromEntries(Object.entries(says).map(([k, value]) => [k, { value }]))) : res;
      }) as typeof fetch;
      if (!own) vi.stubGlobal("fetch", follows);
      try {
        const up = uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, ...(own && { fetch: follows }) });
        await rejectsWith(up, "E2eeInvalidInput", { what: "upload" });
      } finally {
        vi.unstubAllGlobals();
      }
      expect(seen).toEqual(calls);
    }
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

  // Review of PR 8 (N5 and the CodeRabbit threads on the multipart upload).
  it("a part size the server inflates (above 32 MiB when not needed, or over 10,000 parts) is refused and aborted", async () => {
    const plain = bytes(40 * CHUNK + 3, 13);
    for (const partSize of [64 * 1024 * 1024, 1]) {
      const f = fakeStorage({ partSize });
      await rejectsWith(uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f.fetchImpl }), "E2eeInvalidInput", { what: "upload" });
      expect(f.calls).toEqual(["create", "abort"]);
    }
  });

  it("a concurrency that is not a finite number uses the default (parts in flight stay bounded)", async () => {
    const f = fakeStorage({ partSize: 2048 });
    const plain = bytes(40 * CHUNK + 3, 14);
    const ref = await uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, concurrency: Number.NaN, partAttempts: Number.POSITIVE_INFINITY, fetch: f.fetchImpl });
    expect(f.peak()).toBeLessThanOrEqual(3);
    expect(await openFileBytes(f.objects.get("_storage_m")!, ref)).toEqual(plain);
  });

  it("a part that fails while the source stalls: the read is cancelled, the upload aborted, never completed", async () => {
    const f = fakeStorage({ partSize: 2048, rejectPart: 1 });
    const plain = bytes(40 * CHUNK + 3, 15);
    let cancelled = false;
    let given = false;
    // Gives the first 5000 bytes, then never answers again (a stalled network source).
    const stalled = new ReadableStream<Uint8Array>({
      pull(c) {
        if (given) return new Promise<void>(() => undefined);
        given = true;
        c.enqueue(plain.slice(0, 5000));
      },
      cancel() {
        cancelled = true;
      },
    });
    await rejectsWith(uploadEncryptedFile(f.client, stalled, { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f.fetchImpl }), "E2eeInvalidInput", { what: "upload" });
    expect(cancelled).toBe(true);
    expect(f.calls).toContain("abort");
    expect(f.calls).not.toContain("complete");
  });

  it("the caller's abort: the original error is kept and the multipart abort still goes out (its own signal)", async () => {
    const ac = new AbortController();
    const f = fakeStorage({ partSize: 2048, onPart: (n) => n === 2 && ac.abort(new Error("user cancelled")) });
    const plain = bytes(40 * CHUNK + 3, 16);
    await expect(uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, concurrency: 1, fetch: f.fetchImpl, signal: ac.signal })).rejects.toThrow("user cancelled");
    expect(f.calls.at(-1)).toBe("abort");
    expect(f.calls).not.toContain("complete");
  });

  it("a failed part cancels a stalled sibling request: the upload rejects and aborts without waiting for it", async () => {
    const f = fakeStorage({ partSize: 2048, stallPart: 1, rejectPart: 2 });
    const plain = bytes(40 * CHUNK + 3, 18);
    await rejectsWith(uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, concurrency: 2, fetch: f.fetchImpl }), "E2eeInvalidInput", { what: "upload" });
    expect(f.calls.at(-1)).toBe("abort");
    expect(f.calls).not.toContain("complete");
  });

  // Third fix round (CodeRabbit r4733696654, r4733696655, r4733696666).
  const HUNG = Symbol("hung");
  const settle = <T>(p: Promise<T>) => Promise.race([p.then((x) => ({ ok: x }), (e: unknown) => ({ err: e })), new Promise<typeof HUNG>((r) => setTimeout(() => r(HUNG), 2000))]);

  it("multipart through a real EmberClient: its mutation is a method that reads `this` (r4733696655)", async () => {
    const f = fakeStorage({ partSize: 2048 });
    const server = new FakeEmberServer({ mutations: { "storage:generateUploadUrl": (_db, args) => (f.client.tickets.push(args), { storageId: "_storage_m", token: "t", shard: "global:main", multipart: { partSize: 2048 } }) } });
    const real = new EmberClient({ url: "http://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "global:main" });
    try {
      const plain = bytes(10 * CHUNK + 5, 21);
      // The closure fake never read `this`; the real client's `mutation` does (`this.closed`): unbound it threw.
      const ref = await uploadEncryptedFile(real as unknown as EncryptedFilesClient, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f.fetchImpl });
      expect(f.client.tickets[0]).toMatchObject({ multipart: true, contentType: E2EE_FILE_CONTENT_TYPE });
      expect(f.calls.at(-1)).toBe("complete");
      expect(await openFileBytes(f.objects.get("_storage_m")!, ref)).toEqual(plain);
    } finally {
      real.close();
    }
  });

  it("a small stream that stalls: the caller's abort rejects with its reason at once and cancels the source (r4733696654)", async () => {
    const f = fakeStorage();
    let cancelled = false;
    let given = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull(c) {
        if (given) return new Promise<void>(() => undefined);
        given = true;
        c.enqueue(bytes(1000));
      },
      cancel() {
        cancelled = true;
      },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user cancelled small")), 20);
    const got = await settle(uploadEncryptedFile(f.client, stalled, { size: 4096, chunkSize: CHUNK, signal: ac.signal }));
    // Used to wait for the source for good: the signal only reached `files.upload`, after the whole file was read.
    expect(got).not.toBe(HUNG);
    expect((got as { err: Error }).err.message).toBe("user cancelled small");
    expect(cancelled).toBe(true);
    expect(f.client.tickets).toEqual([]);
    // An async iterable that stalls in `next()` (its `return()` queues behind it): rejects all the same.
    const ac2 = new AbortController();
    const iter = (async function* () {
      yield bytes(1000);
      await new Promise(() => undefined);
    })();
    setTimeout(() => ac2.abort(new Error("user cancelled iterable")), 20);
    const got2 = await settle(uploadEncryptedFile(f.client, iter, { size: 4096, chunkSize: CHUNK, signal: ac2.signal }));
    expect(got2).not.toBe(HUNG);
    expect((got2 as { err: Error }).err.message).toBe("user cancelled iterable");
    // Already aborted: rejects with the reason before reading anything; the exact-length check still holds on EOF.
    const ac3 = new AbortController();
    ac3.abort(new Error("before"));
    await expect(uploadEncryptedFile(f.client, pieces(bytes(4096), 999), { size: 4096, chunkSize: CHUNK, signal: ac3.signal })).rejects.toThrow("before");
    await rejectsWith(uploadEncryptedFile(f.client, pieces(bytes(4000), 999), { size: 4096, chunkSize: CHUNK }), "E2eeInvalidInput", { what: "file", reason: "length" });
  });

  it("a failed part while an async iterable stalls in next(): the abort goes out and the upload rejects (r4733696666)", async () => {
    const f = fakeStorage({ partSize: 2048, rejectPart: 1 });
    const plain = bytes(40 * CHUNK + 3, 22);
    // Enough for the first part, then `next()` never settles: `return()` (the stream's cancel) queues behind it.
    const iter = (async function* () {
      yield plain.slice(0, 5000);
      await new Promise(() => undefined);
    })();
    const got = await settle(uploadEncryptedFile(f.client, iter, { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f.fetchImpl }));
    // Used to await the source's teardown first: never rejected, and the server never got `abort`.
    expect(got).not.toBe(HUNG);
    expect((got as { err: { code?: string } }).err.code).toBe("E2eeInvalidInput");
    expect(f.calls).toContain("abort");
    expect(f.calls).not.toContain("complete");
    // A ReadableStream whose cancel callback never settles: the same.
    const f2 = fakeStorage({ partSize: 2048, rejectPart: 1 });
    let given = false;
    const stuck = new ReadableStream<Uint8Array>({
      pull(c) {
        if (given) return new Promise<void>(() => undefined);
        given = true;
        c.enqueue(plain.slice(0, 5000));
      },
      cancel: () => new Promise<void>(() => undefined),
    });
    const got2 = await settle(uploadEncryptedFile(f2.client, stuck, { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f2.fetchImpl }));
    expect(got2).not.toBe(HUNG);
    expect(f2.calls).toContain("abort");
  });

  it("a very large file: the server's doubled part size (80 MiB for ~400 GiB) is accepted, not refused", async () => {
    // What the server's partPlan gives: 10 MiB doubled until the parts fit 10,000.
    const size = 400 * 1024 ** 3;
    const total = sealedFileSize(size, 1024 * 1024);
    let ps = 10 * 1024 * 1024;
    while (Math.ceil(total / ps) > 10_000) ps *= 2;
    expect(ps).toBe(80 * 1024 * 1024);
    const f = fakeStorage({ partSize: ps });
    const empty = new ReadableStream<Uint8Array>({ pull: (c) => c.close() });
    // The plan passes; the (empty) source then fails its length, not the part-size check.
    await rejectsWith(uploadEncryptedFile(f.client, empty, { size, fetch: f.fetchImpl }), "E2eeInvalidInput", { what: "file", reason: "length" });
    expect(f.calls).toEqual(["create", "abort"]);
  });

  it("the caller's abort stops the wait for the upload ticket: checked before the mutation, then raced (CodeRabbit r4733881538)", async () => {
    const plain = bytes(8 * CHUNK, 21);
    // Already aborted: the ticket mutation is never called.
    const f = fakeStorage({ partSize: 4096 });
    const ac = new AbortController();
    ac.abort(new Error("cancelled before the ticket"));
    await expect(uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f.fetchImpl, signal: ac.signal })).rejects.toThrow("cancelled before the ticket");
    expect(f.client.tickets).toEqual([]);
    expect(f.calls).toEqual([]);
    // A ticket mutation that never answers: the abort rejects at once, and nothing reaches the multipart endpoint.
    const f2 = fakeStorage({ partSize: 4096, ticket: () => new Promise(() => undefined) });
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(new Error("cancelled while waiting for the ticket")), 20);
    const got = await settle(uploadEncryptedFile(f2.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, fetch: f2.fetchImpl, signal: ac2.signal }));
    expect(got).not.toBe(HUNG);
    expect((got as { err?: Error }).err?.message).toBe("cancelled while waiting for the ticket");
    expect(f2.calls).toEqual([]);
  });

  it("a part's retry backoff ends as soon as the upload is cancelled (CodeRabbit r4733881540)", async () => {
    const ac = new AbortController();
    let abortedAt = 0;
    // Part 2 always answers 503: its job sleeps 500 ms, 1 s, 2 s... between attempts.
    const f = fakeStorage({
      partSize: 4096,
      busyPart: 2,
      onPart: (n) =>
        n === 2 &&
        !abortedAt &&
        setTimeout(() => {
          abortedAt = Date.now();
          ac.abort(new Error("user cancelled during backoff"));
        }, 20),
    });
    const plain = bytes(8 * CHUNK, 22);
    const up = uploadEncryptedFile(f.client, pieces(plain, 999), { size: plain.length, chunkSize: CHUNK, multipartThreshold: 1000, concurrency: 1, partAttempts: 10, fetch: f.fetchImpl, signal: ac.signal });
    await expect(up).rejects.toThrow("user cancelled during backoff");
    // Used to wait out the sleep (500 ms here, up to 8 s) before the upload rejected and the abort went out.
    expect(Date.now() - abortedAt).toBeLessThan(300);
    expect(f.calls.at(-1)).toBe("abort");
  });
});
