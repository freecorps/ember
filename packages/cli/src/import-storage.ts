// The files of a snapshot's `_storage` in `ember import convex` (docs/design/import-at-scale.md §6): which shards get each one, and their
// way there, many at once.
import { createHash } from "node:crypto";
import type { ImportConfig, ImportDoc, ImportFileRow } from "@freecorps/ember-server";
import { SHARD_RE, normalizeSha256, someIds, type AdminClient, type ConvexImportOptions, type ConvexImportReport, type ConvexSnapshot } from "./import-convex.ts";
import { Window } from "./import-load.ts";
import { PlanDigest } from "./import-partition.ts";
import type { ImportState } from "./import-state.ts";
import type { ZipEntry } from "./zip.ts";

/** File → the shards of the documents that name it. */
export type FileRefs = ReadonlyMap<string, ReadonlySet<string>>;

export function storageTargets(config: ImportConfig, refs: FileRefs, doc: ImportDoc): string[] {
  const r = refs.get(doc._id);
  if (r?.size) return [...r].sort();
  const s = config.route("_storage", doc);
  if (s && !SHARD_RE.test(s)) throw new Error(`import.config route: _storage ${doc._id} → ${JSON.stringify(s)} is not a shard name (kind:key)`);
  return s ? [s] : [];
}

/** Whether this run sends files. */
export const sendsFiles = (o: ConvexImportOptions): boolean => !o.only?.length || o.only.includes("_storage");

/** Which file goes to which shard. `routed`: those that no document names. (The others follow their documents, also to a shard that names them later.) */
export async function filesDigest(snap: ConvexSnapshot, config: ImportConfig, refs: FileRefs): Promise<{ all: PlanDigest; routed: PlanDigest }> {
  const out = { all: new PlanDigest(), routed: new PlanDigest() };
  for await (const text of snap.zip.lines(snap.storage!)) {
    const doc = JSON.parse(text) as ImportDoc;
    for (const shard of storageTargets(config, refs, doc)) for (const d of refs.get(doc._id)?.size ? [out.all] : [out.all, out.routed]) d.add("_storage", doc._id, shard);
  }
  return out;
}

/** What the documents name and the snapshot's list of files does not have. Without a list nobody knows. */
async function unlistedFiles(snap: ConvexSnapshot, refs: FileRefs): Promise<Set<string>> {
  const ids = new Set(snap.storage ? refs.keys() : []);
  if (ids.size) for await (const text of snap.zip.lines(snap.storage!)) ids.delete((JSON.parse(text) as ImportDoc)._id);
  return ids;
}

/** The same by shard, in the order of their names. */
export async function unlistedByShard(snap: ConvexSnapshot, refs: FileRefs): Promise<Array<[shard: string, ids: string[]]>> {
  const out = new Map<string, string[]>();
  for (const id of await unlistedFiles(snap, refs)) for (const shard of refs.get(id)!) out.set(shard, out.get(shard) ?? []).get(shard)!.push(id);
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The shards that `importFiles` is going to write to. */
export async function fileShards(o: ConvexImportOptions, snap: ConvexSnapshot, config: ImportConfig, refs: FileRefs, state: ImportState, again: ReadonlySet<string>, mine: (shard: string) => boolean): Promise<Set<string>> {
  const out = new Set<string>();
  if (!snap.storage || !sendsFiles(o) || (state.files.done && !again.size)) return out;
  let line = 0;
  for await (const text of snap.zip.lines(snap.storage)) {
    line++;
    const doc = JSON.parse(text) as ImportDoc;
    if (snap.blobs.has(doc._id)) for (const shard of storageTargets(config, refs, doc)) if (!mine(shard)) continue;
    else if (line > state.files.line || again.has(shard)) out.add(shard);
  }
  return out;
}

/** Files that `unlistedFiles` found, in words: by shard, the first few of each. */
export function unlistedText(of: ReadonlyMap<string, readonly string[]>, then: string): string | null {
  if (!of.size) return null;
  const some = [...of].slice(0, 10).map(([shard, ids]) => `${shard}: ${someIds(ids)}`);
  return `${new Set([...of.values()].flat()).size} file(s) that documents name are not in the snapshot's list of files (_storage)${then} (${some.join("; ")}${of.size > some.length ? "; ..." : ""})`;
}

/** Files go up in blocks: after each the state says how far they are, so a stop has at most one block sent again. */
const BLOCK_FILES = 1000;
const BLOCK_BYTES = 1e9;
/** Of files under way at once. The Worker has each one whole in memory, and an isolate, which may serve the app too, has 128 MB. */
const FILE_BYTES = 64 * 1024 * 1024;
/** Rows of files in a request. */
const ROWS = 200;

type Upload = { doc: ImportDoc & { sha256?: unknown; contentType?: unknown }; blob: ZipEntry; shards: string[] };

/** What a load of files needs: none in a dry run, which only counts. */
export type FileTarget = {
  admin: AdminClient;
  concurrency: number;
  state: ImportState;
  save: () => void;
  /** Before the first write to a shard. */
  begin: (shard: string) => Promise<void>;
  /** The shards that get again what an earlier run sent them: they lack some of it. */
  again: ReadonlySet<string>;
  /** Not a shard that another machine loads. */
  mine: (shard: string) => boolean;
  /** The target has too much, or does not answer. */
  busy: (why: unknown) => void;
};

export async function importFiles(o: ConvexImportOptions, snap: ConvexSnapshot, config: ImportConfig, refs: FileRefs, report: ConvexImportReport, shards: Set<string>, log: (l: string) => void, to: FileTarget | null): Promise<void> {
  if (!snap.storage || !sendsFiles(o)) return;
  const f = report.files;
  const state = to?.state.files;
  if (state?.done && !to!.again.size) {
    f.imported = state.imported;
    log(`_storage: already imported (${f.imported} files)`);
    return;
  }
  // The lines of an earlier run, whose files go again to the shards that lack some.
  const sentTo = state?.line ?? 0;
  let line = 0;
  let bucket = true;
  let block: Upload[] = [];
  let bytes = 0;
  const flush = async () => {
    if (block.length) bucket = await sendBlock(to!, snap, block, f, log);
    [block, bytes] = [[], 0];
    if (!bucket) return;
    // (Never back: what is sent again is sent to some shards only.)
    state!.line = Math.max(state!.line, line);
    state!.imported = Math.max(state!.imported, f.imported);
    to!.save();
  };
  for await (const text of snap.zip.lines(snap.storage)) {
    line++;
    const doc = JSON.parse(text) as Upload["doc"];
    f.entries++;
    const every = storageTargets(config, refs, doc);
    if (!every.length) {
      f.skipped++;
      continue;
    }
    const all = to ? every.filter(to.mine) : every;
    if (!all.length) {
      f.elsewhere = (f.elsewhere ?? 0) + 1;
      continue;
    }
    const blob = snap.blobs.get(doc._id);
    if (!blob) {
      f.missingBytes++;
      continue;
    }
    for (const t of all) shards.add(t);
    f.imported++;
    const targets = to === null || !bucket ? [] : line <= sentTo ? all.filter((t) => to.again.has(t)) : all;
    if (targets.length) {
      block.push({ doc, blob, shards: targets });
      bytes += blob.size;
    }
    if (block.length >= BLOCK_FILES || bytes >= BLOCK_BYTES) await flush();
  }
  if (to) {
    if (bucket) await flush();
    if (bucket) {
      to.state.files = { line, done: true, imported: f.imported };
      to.save();
    } else {
      f.imported = to.state.files.imported;
      const text = "this deployment has no files bucket (resources.files in ember.json): _storage was not imported";
      report.warnings.push(text);
      log(`warning: ${text}`);
    }
  }
  log(`_storage: ${f.entries} entries, ${f.imported} imported, ${f.skipped} not referenced (skipped), ${f.missingBytes} without bytes${f.elsewhere ? `, ${f.elsewhere} of other machines alone` : ""}`);
  if (f.skipped) {
    const text = `${f.skipped} file(s) of the snapshot were not imported: no v.file() field names them, and \`route("_storage", doc)\` of import.config gives no shard. Where the app has their ids in a string, or outside of the database, return their shard there`;
    report.warnings.push(text);
    log(`warning: ${text}`);
  }
}

/** The bytes of a block's files, and then, for each shard, the rows that name them: a shard never has a file without its bytes. false: there is no bucket. */
async function sendBlock({ admin, concurrency, begin, busy }: FileTarget, snap: ConvexSnapshot, block: Upload[], f: ConvexImportReport["files"], log: (l: string) => void): Promise<boolean> {
  let bucket = true;
  const rows: ImportFileRow[] = [];
  const through = async <R extends { shard: string; bytes: number; bodyBytes: number }>(send: (r: R) => Promise<void>, all: Iterable<R>, stop: () => boolean) => {
    const window = new Window<R>(concurrency, send, stop, FILE_BYTES);
    const before = admin.onBusy;
    admin.onBusy = (why) => (window.busy(), busy(why));
    try {
      for (const r of all) if (!window.over) await window.push(r);
      await window.end();
    } finally {
      admin.onBusy = before;
    }
  };
  // (Not one at a time for each shard: no shard has a part in it, and the names of a window's lanes only have to be different.)
  const files = block.map((x, i) => ({ shard: String(i), i, bytes: 0, bodyBytes: x.blob.size }));
  const putFile = async ({ i }: { i: number }) => {
    const { doc, blob, shards } = block[i]!;
    const bytes = await snap.zip.bytes(blob);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const contentType = typeof doc.contentType === "string" ? doc.contentType : null;
    for (const shard of shards) {
      const q = new URLSearchParams({ shard, sha256, ...(contentType === null ? {} : { contentType }) });
      try {
        await admin.call("PUT", `/api/_ember/import/blob?${q}`, bytes, { "content-length": String(bytes.length) });
      } catch (e) {
        if ((e as { code?: string }).code !== "files_unavailable") throw e;
        bucket = false;
        return;
      }
      f.uploads++;
    }
    rows[i] = { id: doc._id, sha256, size: bytes.length, contentType, createdAt: doc._creationTime };
  };
  await through(putFile, files, () => !bucket);
  if (!bucket) return false;
  const lists = new Map<string, ImportFileRow[]>();
  for (const [i, { doc, shards }] of block.entries()) {
    const given = normalizeSha256(doc.sha256);
    if (given && given !== rows[i]!.sha256) {
      f.shaMismatch++;
      log(`warning: _storage ${doc._id}: sha256 in the snapshot (${given}) differs from its bytes (${rows[i]!.sha256}); the bytes win`);
    }
    for (const shard of shards) lists.set(shard, lists.get(shard) ?? []).get(shard)!.push(rows[i]!);
  }
  const requests = [...lists].flatMap(([shard, list]) => Array.from({ length: Math.ceil(list.length / ROWS) }, (_, n) => ({ shard, rows: list.slice(n * ROWS, (n + 1) * ROWS), bytes: 0, bodyBytes: 0 })));
  await through(
    async ({ shard, rows }) => {
      await begin(shard);
      await admin.call("POST", "/api/_ember/import/files", { shard, rows });
    },
    requests,
    () => false,
  );
  return true;
}
