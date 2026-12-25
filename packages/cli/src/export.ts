// `ember export` and `ember import ember <zip>` (PLAN §22 L4, contracts.md "Importing from Convex", Ember format):
// a ZIP with JSON Lines per shard and table plus the files, so a staging deployment can be refreshed from another
// deployment without Convex. Layout:
//   ember-export.json                                  { format: "ember-export", version, project, createdAt, shards: [...] }
//   shards/<base64url(shard)>/<table>/documents.jsonl   one document per line (tagged JSON: bigint, bytes)
//   shards/<base64url(shard)>/_storage/documents.jsonl  `_files` rows { id, sha256, size, contentType, createdAt }
//   files/<sha256>                                     bytes, once per content
//   shards/<base64url(shard)>/_blobs/documents.jsonl    bodies of `v.blob()` fields { id, size, text, table, createdAt }, a small one's `bytes` too
//   blobs/<base64url(shard)>/<id>                       the bytes of the others
// `version` is 2 when a shard has bodies, so that a CLI that does not know them refuses the file instead of importing it without them.
// Read through the admin endpoints `import/meta`, `import/export` and `files/content`; written back through the same
// `import/*` endpoints the Convex import uses (ids, `_creationTime` and storage ids kept).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { isProjectionTable, type ForeignIds, type ImportBody, type ImportExportPage, type ImportFileRow, type ImportMeta, type SchemaManifest } from "@freecorps/ember-server";
import { loadProjectCode } from "./build.ts";
import type { Project } from "./config.ts";
import { sendBodies, type OutBody } from "./import-bodies.ts";
import { AdminClient, finishImport, type ImportTarget } from "./import-convex.ts";
import { ZipReader, ZipWriter } from "./zip.ts";

export const EXPORT_FORMAT = "ember-export";
const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  version: 1 | 2;
  project: string;
  createdAt: number;
  shards: Array<{ name: string; foreignIds: ForeignIds | null; classicTables: string[]; tables: Record<string, number>; files: number; /** Bodies of `v.blob()` fields. */ blobs?: number; /** Those of them whose bytes the shard did not have. */ missingBlobs?: string[] }>;
}

export async function exportEmber(o: { project: Project; target: ImportTarget; shards: string[]; out: string; log?: (l: string) => void }): Promise<ExportManifest> {
  const log = o.log ?? (() => {});
  if (!o.shards.length) throw new Error("ember export: no shard (pass --shard kind:key, repeatable, or --all)");
  const admin = new AdminClient(o.target);
  // Written to `<out>.partial` and renamed when complete: a failed export never leaves a truncated zip at `out`.
  const partial = `${o.out}.partial`;
  const zip = new ZipWriter(partial);
  try {
    const manifest: ExportManifest = { format: EXPORT_FORMAT, version: 1, project: o.project.config.project, createdAt: Date.now(), shards: [] };
    const blobs = new Map<string, { shard: string; id: string }>();
    const bodies: Array<{ entry: ExportManifest["shards"][number]; id: string; size: number }> = [];
    const pages = async function* (shard: string, table: string, count: (n: number) => void, since?: number) {
      let after = 0;
      for (;;) {
        const p = await admin.call<ImportExportPage>("GET", `/api/_ember/import/export?${new URLSearchParams({ shard, table, after: String(after), limit: "1000", blobs: "1", ...(since === undefined ? {} : { since: String(since) }) })}`);
        count(p.docs.length);
        for (const d of p.docs) yield `${encodeJson(d)}\n`;
        if (p.next === null) return;
        after = p.next;
      }
    };
    for (const shard of [...new Set(o.shards)].sort()) {
      const meta = await admin.call<ImportMeta>("GET", `/api/_ember/import/meta?blobs=1&shard=${encodeURIComponent(shard)}`);
      const entry: ExportManifest["shards"][number] = { name: shard, foreignIds: meta.foreignIds, classicTables: meta.classicTables, tables: {}, files: 0 };
      for (const t of meta.tables) {
        if (!t.rows) continue;
        let n = 0;
        await zip.add(`shards/${b64url(shard)}/${t.name}/documents.jsonl`, pages(shard, t.name, (k) => (n += k)));
        entry.tables[t.name] = n;
      }
      if (meta.projections?.length) log(`${shard}: ${meta.projections.join(", ")} left out: a projection's rows are other shards', and come back by themselves`);
      if (meta.files) {
        let n = 0;
        const rows = pages(shard, "_storage", (k) => (n += k));
        const seen: string[] = [];
        await zip.add(`shards/${b64url(shard)}/_storage/documents.jsonl`, (async function* () {
          for await (const line of rows) {
            seen.push(line);
            yield line;
          }
        })());
        for (const line of seen) {
          const r = decodeJson(line) as ImportFileRow;
          if (r.sha256 && !blobs.has(r.sha256)) blobs.set(r.sha256, { shard, id: r.id });
        }
        entry.files = n;
      }
      // After the documents: also the bodies that one of them named and that were replaced since. (An older runtime has no clock here, and no bodies.)
      if (meta.now !== undefined) {
        let n = 0;
        const rows = pages(shard, "_blobs", (k) => (n += k), meta.now);
        const first = await rows.next();
        if (!first.done) {
          await zip.add(`shards/${b64url(shard)}/_blobs/documents.jsonl`, (async function* () {
            for (let r: IteratorResult<string, void> = first; !r.done; r = await rows.next()) {
              const { id, size, bytes } = decodeJson(r.value) as ImportBody;
              if (!bytes) bodies.push({ entry, id, size });
              yield r.value;
            }
          })());
          entry.blobs = n;
          manifest.version = 2;
        }
      }
      manifest.shards.push(entry);
      log(`${shard}: ${Object.values(entry.tables).reduce((a, b) => a + b, 0)} documents, ${entry.files} files${entry.blobs ? `, ${entry.blobs} v.blob() bodies` : ""}`);
    }
    for (let i = 0; i < bodies.length; i += BODIES_AT_ONCE) {
      const some = bodies.slice(i, i + BODIES_AT_ONCE);
      const got = await Promise.all(some.map(({ entry, id, size }) => bodyOf(admin, entry.name, id, size)));
      for (const [k, { entry, id }] of some.entries()) {
        const bytes = got[k];
        if (bytes) await zip.add(`blobs/${b64url(entry.name)}/${id}`, bytes);
        else {
          (entry.missingBlobs ??= []).push(id);
          log(`warning: ${entry.name}: the body ${id} of a v.blob() field has no bytes any more: the export is without it`);
        }
      }
    }
    for (const [sha, { shard, id }] of blobs) {
      const bytes = await admin.bytes(`/api/_ember/files/content?${new URLSearchParams({ shard, id })}`);
      await zip.add(`files/${sha}`, bytes);
    }
    await zip.add("ember-export.json", JSON.stringify(manifest, null, 2));
    await zip.close();
    renameSync(partial, o.out);
    return manifest;
  } catch (e) {
    await zip.abort();
    rmSync(partial, { force: true });
    throw e;
  }
}

const BODIES_AT_ONCE = 8;

/** The bytes of a body; null when the shard does not have them (its object was deleted). */
async function bodyOf(admin: AdminClient, shard: string, id: string, size: number): Promise<Uint8Array | null> {
  let bytes: Uint8Array;
  try {
    bytes = await admin.bytes(`/api/_ember/import/body?${new URLSearchParams({ shard, id })}`);
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
  if (bytes.byteLength !== size) throw new Error(`${shard}: the body ${id} has ${bytes.byteLength} bytes and its row says ${size}`);
  return bytes;
}

type ImportEmberState = { version: 1; zip: { path: string; size: number; mtimeMs: number }; url: string; done: Record<string, number>; finished: string[] };

export interface EmberImportReport {
  shards: Array<{ name: string; documents: number; invalid: number; files: number; blobs: number; skippedTables: string[] }>;
}

/** `ember import ember <zip>`: every shard of an `ember export`, resumable per (shard, table). */
export async function importEmber(o: { project: Project; target: ImportTarget; zip: string; fresh?: boolean; strict?: boolean; log?: (l: string) => void }): Promise<EmberImportReport> {
  const log = o.log ?? (() => {});
  const schema = (await loadProjectCode(o.project)).schema as { manifest?: SchemaManifest } | undefined;
  const local = schema?.manifest;
  if (!local) throw new Error("ember/schema.ts must export default defineSchema({...})");
  const zip = await ZipReader.open(o.zip);
  try {
    const m = zip.entry("ember-export.json");
    if (!m) throw new Error(`${o.zip}: not an ember export (no ember-export.json)`);
    const manifest = JSON.parse((await zip.bytes(m)).toString("utf8")) as ExportManifest;
    if (manifest.format !== EXPORT_FORMAT || (manifest.version !== 1 && manifest.version !== 2)) throw new Error(`${o.zip}: unknown export format ${manifest.format} v${manifest.version}`);
    const st = statSync(o.zip);
    const dir = join(o.project.stateDir, "import");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `ember-${createHash("sha256").update(`${resolve(o.zip)}\n${st.size}\n${st.mtimeMs}\n${o.target.url}`).digest("hex").slice(0, 16)}.json`);
    if (o.fresh) rmSync(file, { force: true });
    const state: ImportEmberState = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: 1, zip: { path: resolve(o.zip), size: st.size, mtimeMs: st.mtimeMs }, url: o.target.url, done: {}, finished: [] };
    const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
    const admin = new AdminClient(o.target);
    const report: EmberImportReport = { shards: [] };
    for (const s of manifest.shards) {
      const r = { name: s.name, documents: 0, invalid: 0, files: 0, blobs: 0, skippedTables: [] as string[] };
      report.shards.push(r);
      if (state.finished.includes(s.name)) continue;
      const tables = Object.keys(s.tables).filter((t) => {
        if (local.tables[t] && !t.includes("$")) return true;
        r.skippedTables.push(t);
        return false;
      });
      const own = r.skippedTables.filter((t) => !isProjectionTable(t));
      if (own.length < r.skippedTables.length) log(`${s.name}: ${r.skippedTables.filter(isProjectionTable).join(", ")} not imported: a projection's rows come back by themselves, from the index buckets`);
      if (own.length) log(`warning: ${s.name}: tables not in ember/schema.ts, not imported: ${own.join(", ")}`);
      await admin.call("POST", "/api/_ember/import/begin", { shard: s.name, tables, blobs: true, ...(s.foreignIds ? { foreignIds: s.foreignIds } : {}) });
      const bodiesEntry = zip.entry(`shards/${b64url(s.name)}/_blobs/documents.jsonl`);
      if (bodiesEntry) {
        const key = `${s.name}\u0000_blobs`;
        const from = state.done[key] ?? 0;
        let line = 0;
        let some: OutBody[] = [];
        const send = async () => {
          r.blobs += await sendBodies(admin, s.name, some);
          some = [];
          state.done[key] = line;
          save();
        };
        for await (const text of zip.lines(bodiesEntry)) {
          line++;
          if (line <= from) continue;
          const { bytes, ...row } = decodeJson(text) as ImportBody;
          const entry = bytes ? undefined : zip.entry(`blobs/${b64url(s.name)}/${row.id}`);
          if (bytes || entry) some.push({ ...row, content: async () => bytes ?? new Uint8Array(await zip.bytes(entry!)) });
          else log(`warning: ${s.name}: the body ${row.id} of a v.blob() field has no bytes in the export: not imported`);
          if (some.length >= 250) await send();
        }
        await send();
      }
      for (const t of tables) {
        const key = `${s.name}\u0000${t}`;
        const entry = zip.entry(`shards/${b64url(s.name)}/${t}/documents.jsonl`);
        if (!entry) continue;
        const from = state.done[key] ?? 0;
        let line = 0;
        let batch: string[] = [];
        let bytes = 0;
        const send = async () => {
          if (!batch.length) return;
          const body = `{"shard":${JSON.stringify(s.name)},"table":${JSON.stringify(t)},${o.strict ? '"strict":true,' : ""}"docs":[${batch.join(",")}]}`;
          const res = await admin.call<{ written: number; invalid: unknown[] }>("POST", "/api/_ember/import/batch", new TextEncoder().encode(body), { "content-type": "application/json" });
          r.documents += res.written;
          r.invalid += res.invalid.length;
          batch = [];
          bytes = 0;
          state.done[key] = line;
          save();
        };
        for await (const text of zip.lines(entry)) {
          line++;
          if (line <= from) continue;
          // Lines are tagged JSON already: sent as they are.
          batch.push(text);
          bytes += text.length;
          if (batch.length >= 500 || bytes >= 1_500_000) await send();
        }
        await send();
        state.done[key] = line;
        save();
      }
      const filesEntry = zip.entry(`shards/${b64url(s.name)}/_storage/documents.jsonl`);
      if (filesEntry) {
        let rows: ImportFileRow[] = [];
        for await (const text of zip.lines(filesEntry)) {
          const row = decodeJson(text) as ImportFileRow;
          const blob = zip.entry(`files/${row.sha256}`);
          if (!blob) {
            log(`warning: ${s.name}: file ${row.id} has no bytes in the export: not imported`);
            continue;
          }
          const data = await zip.bytes(blob);
          const q = new URLSearchParams({ shard: s.name, sha256: row.sha256, ...(row.contentType ? { contentType: row.contentType } : {}) });
          await admin.call("PUT", `/api/_ember/import/blob?${q}`, new Uint8Array(data), { "content-length": String(data.length) });
          rows.push(row);
          if (rows.length >= 200) {
            await admin.call("POST", "/api/_ember/import/files", { shard: s.name, rows });
            r.files += rows.length;
            rows = [];
          }
        }
        if (rows.length) await admin.call("POST", "/api/_ember/import/files", { shard: s.name, rows });
        r.files += rows.length;
      }
      const missing = await finishImport(admin, s.name);
      if (missing) log(`warning: ${missing}`);
      state.finished.push(s.name);
      save();
      log(`${s.name}: ${r.documents} documents, ${r.files} files${r.blobs ? `, ${r.blobs} v.blob() bodies` : ""}`);
    }
    return report;
  } finally {
    await zip.close();
  }
}
