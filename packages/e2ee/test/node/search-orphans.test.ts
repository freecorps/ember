// The encrypted search checkpoint without Web Locks (`persistentEncryptedIndex({ lock: null })`, #203, PR 6): page
// blobs no manifest names are reclaimed, and a page another writer is writing right now never is.
//   (a) a save with no prior load: the pages of the manifest it replaces are superseded and removed;
//   (b) a writer that crashed before its cleanup (or before its manifest): its leftovers are swept once
//       `orphanGraceMs` old (by the time in their id), never before;
//   (c) two tabs: one tab's fresh pages, written but not yet named by its manifest, survive the other's cleanup;
//   (d) `forget()` after a failed cleanup: the next writer, a new instance, sweeps what it left;
// and ids from before the time prefix (16 hex) still load.
import { describe, expect, it } from "vitest";
import { aesGcmEncrypt } from "../../src/crypto/aes.ts";
import { concat, hex, utf8 } from "../../src/crypto/bytes.ts";
import { hkdf, sha256 } from "../../src/crypto/hkdf.ts";
import { randomBytes } from "../../src/crypto/provider.ts";
import { memoryBlobStore, persistentEncryptedIndex, type BlobStore } from "../../src/search/opfs-encrypted-vfs.ts";

const KEY = new Uint8Array(32).fill(7);
const PAGE = 4096;
const GRACE = 10 * 60_000;
const image = (fill: number, pages = 3) => new Uint8Array(PAGE * pages).fill(fill);
const pagesOf = (blobs: { files: Map<string, Uint8Array> }) => [...blobs.files.keys()].filter((f) => f.startsWith("ix.p")).sort();

function rig() {
  const blobs = memoryBlobStore();
  let clock = Date.UTC(2026, 10, 30);
  const open = (o: { blobs?: BlobStore } = {}) => persistentEncryptedIndex({ blobs: o.blobs ?? blobs, key: KEY, name: "ix", pageSize: PAGE, lock: null, now: () => clock });
  return { blobs, open, tick: (ms: number) => (clock += ms), now: () => clock };
}

describe("persistentEncryptedIndex without a lock: orphan page blobs", () => {
  it("page ids carry the writer's clock; the grace and clock options are checked", async () => {
    const r = rig();
    await r.open().save(image(1));
    for (const f of pagesOf(r.blobs)) expect(f).toMatch(new RegExp(`^ix\\.p\\d\\.1\\.${r.now().toString(16).padStart(12, "0")}-[0-9a-f]{16}$`));
    for (const bad of [-1, 1.5, Number.NaN]) expect(() => persistentEncryptedIndex({ blobs: r.blobs, key: KEY, name: "ix", lock: null, orphanGraceMs: bad })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
  });

  it("(a) a save with no prior load removes the pages of the manifest it replaces", async () => {
    const r = rig();
    await r.open().save(image(1));
    const first = pagesOf(r.blobs);
    expect(first).toHaveLength(3);
    // Another instance (a new tab, a restart) saves without loading first.
    expect(await r.open().save(image(2))).toMatchObject({ written: 3, cleanup: "done" });
    const now = pagesOf(r.blobs);
    expect(now).toHaveLength(3);
    expect(now.some((f) => first.includes(f))).toBe(false);
    expect([...(await r.open().load())!].every((x) => x === 2)).toBe(true);
  });

  it("(b) a writer that crashed before its cleanup, or before its manifest: swept once orphanGraceMs old, never before", async () => {
    const r = rig();
    // Crash before the cleanup: the deletes never happen.
    const noDelete = { ...r.blobs, delete: async () => Promise.reject(new Error("crashed")) };
    const a = r.open({ blobs: noDelete });
    await a.save(image(1));
    expect(await a.save(image(2))).toMatchObject({ cleanup: "failed" });
    // Crash before the manifest: pages written, nothing published.
    const noManifest = { ...r.blobs, put: async (n: string, b: Uint8Array) => (n === "ix.m" ? Promise.reject(new Error("crashed")) : r.blobs.put(n, b)) };
    await expect(r.open({ blobs: noManifest }).save(image(3))).rejects.toThrow();
    expect(pagesOf(r.blobs)).toHaveLength(9);
    // A new writer before the grace: only what it can prove superseded (the manifest it replaces) goes.
    r.tick(GRACE - 1);
    await r.open().save(image(4));
    expect(pagesOf(r.blobs)).toHaveLength(3 + 3 + 3); // its own 3, the crashed ones (6) kept, image 2's (3) removed
    // After the grace: every page no manifest names goes.
    r.tick(GRACE);
    const w = r.open();
    expect(await w.save(image(5))).toMatchObject({ cleanup: "done" });
    expect(pagesOf(r.blobs)).toHaveLength(3);
    expect([...(await r.open().load())!].every((x) => x === 5)).toBe(true);
  });

  it("(c) two tabs: one tab's fresh pages (written, manifest not yet published) survive the other's cleanup", async () => {
    const r = rig();
    await r.open().save(image(1));
    r.tick(GRACE * 3); // the old checkpoint is well past the grace
    // Tab B pauses once its pages are written, before its manifest.
    let resume!: () => void;
    let paused!: () => void;
    const atManifest = new Promise<void>((res) => (paused = res));
    const slow = {
      ...r.blobs,
      put: async (n: string, b: Uint8Array) => {
        if (n === "ix.m") {
          paused();
          await new Promise<void>((res) => (resume = res));
        }
        return r.blobs.put(n, b);
      },
    };
    const b = r.open({ blobs: slow });
    const sb = b.save(image(7));
    await atManifest;
    const bPages = pagesOf(r.blobs).filter((f) => f.includes(`.${r.now().toString(16).padStart(12, "0")}-`));
    expect(bPages).toHaveLength(3);
    // Tab A checkpoints and cleans a moment later (fresh pages are minutes younger than the grace).
    r.tick(1_000);
    await r.open().save(image(8));
    for (const f of bPages) expect(r.blobs.files.has(f), f).toBe(true);
    // B publishes: its manifest is whole and loads.
    resume();
    await sb;
    expect([...(await r.open().load())!].every((x) => x === 7)).toBe(true);
    // A's pages are now superseded by B's manifest and go with the next save once old enough.
    r.tick(GRACE);
    await r.open().save(image(7));
    expect(pagesOf(r.blobs)).toHaveLength(3);
  });

  it("(d) forget() after a failed cleanup: the next writer (a new instance) sweeps what it left", async () => {
    const r = rig();
    let failDeletes = true;
    const flaky = { ...r.blobs, delete: async (n: string) => (failDeletes ? Promise.reject(new Error("io")) : r.blobs.delete(n)) };
    const a = r.open({ blobs: flaky });
    await a.load();
    await a.save(image(1));
    expect(await a.save(image(2))).toMatchObject({ cleanup: "failed" });
    expect(await a.save(image(3))).toMatchObject({ cleanup: "failed" });
    a.forget(); // locked: what it tracked is gone with it
    failDeletes = false;
    expect(pagesOf(r.blobs)).toHaveLength(9);
    r.tick(GRACE);
    await r.open().save(image(3));
    expect(pagesOf(r.blobs)).toHaveLength(3);
    expect([...(await r.open().load())!].every((x) => x === 3)).toBe(true);
  });

  it("a checkpoint written with the earlier 16-hex ids still loads; such a blob is never swept by age (it has none)", async () => {
    const r = rig();
    // The earlier layout, sealed the way the earlier code did (same keys, AADs and manifest).
    const LABEL = "ember-e2ee:v1:search-index";
    const framed = (...parts: Uint8Array[]) =>
      concat(
        ...parts.flatMap((p) => {
          const n = new Uint8Array(4);
          new DataView(n.buffer).setUint32(0, p.length);
          return [n, p];
        }),
      );
    const pageKey = hkdf(KEY, undefined, utf8(`${LABEL}:page:ix`), 32);
    const manifestKey = hkdf(KEY, undefined, utf8(`${LABEL}:manifest:ix`), 32);
    const seal = async (key: Uint8Array, plain: Uint8Array, aad: Uint8Array) => {
      const iv = randomBytes(12);
      return concat(iv, await aesGcmEncrypt(key, iv, plain, aad));
    };
    const pages: { ver: number; id: string; h: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const id = hex(randomBytes(8));
      const b = await seal(pageKey, new Uint8Array(PAGE).fill(40 + i), framed(utf8(`${LABEL}:page`), utf8("ix"), utf8(String(i)), utf8("1"), utf8(id)));
      await r.blobs.put(`ix.p${i}.1.${id}`, b);
      pages.push({ ver: 1, id, h: hex(sha256(b)) });
    }
    await r.blobs.put("ix.m", await seal(manifestKey, utf8(JSON.stringify({ v: 1, size: 2 * PAGE, pageSize: PAGE, pages })), framed(utf8(`${LABEL}:manifest`), utf8("ix"))));
    // An unrelated legacy-id leftover nobody names.
    await r.blobs.put(`ix.p7.3.${hex(randomBytes(8))}`, randomBytes(64));
    const back = (await r.open().load())!;
    expect(back[0]).toBe(40);
    expect(back[PAGE]).toBe(41);
    // A save (no load) supersedes the legacy pages: they are removed; the leftover with no time stays.
    r.tick(GRACE * 10);
    await r.open().save(image(9, 2));
    const left = pagesOf(r.blobs);
    expect(left.filter((f) => f.startsWith("ix.p7."))).toHaveLength(1);
    expect(left).toHaveLength(3);
  });
});
