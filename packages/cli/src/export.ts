// `ember export` and `ember import ember <zip>` (PLAN §22 L4, contracts.md "Importing from Convex", Ember format):
// a ZIP with JSON Lines per shard and table plus the files, so a staging deployment can be refreshed from another
// deployment without Convex. Layout:
//   ember-export.json                                  { format: "ember-export", version, project, createdAt, shards: [...] }
//   shards/<base64url(shard)>/<table>/documents.jsonl   one document per line (tagged JSON: bigint, bytes)
//   shards/<base64url(shard)>/_storage/documents.jsonl  `_files` rows { id, sha256, size, contentType, createdAt, collect? }
//   files/<sha256>                                     bytes, once per content
//   shards/<base64url(shard)>/_blobs/documents.jsonl    bodies of `v.blob()` fields { id, size, text, table, createdAt }, a small one's `bytes` too
//   blobs/<base64url(shard)>/<id>                       the bytes of the others
// `version` is 2 when a shard has bodies, so that a CLI that does not know them refuses the file instead of importing it without them.
// A file or a body that a document names, or that the shard lists, and whose bytes it does not have is said, and named in `missing`.
// Read through the admin endpoints `import/meta`, `import/export` and `files/content`; written back through the same
// `import/*` endpoints the Convex import uses (ids, `_creationTime` and storage ids kept).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { isProjectionTable, refsOf, REPLICATED_SOURCE, type ForeignIds, type ImportBody, type ImportExportPage, type ImportFileRow, type ImportMeta, type SchemaManifest } from "@freecorps/ember-server";
import { loadProjectCode } from "./build.ts";
import type { Project } from "./config.ts";
import { sendBodies, type OutBody } from "./import-bodies.ts";
import { copiesLack, LiveCopies, unsourced, unsourcedLine, type Unsourced } from "./import-copies.ts";
import { AdminClient, finishImport, isCopy, movedText, sendDeleted, type ImportTarget } from "./import-convex.ts";
import { ZipReader, ZipWriter } from "./zip.ts";

export const EXPORT_FORMAT = "ember-export";
const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  version: 1 | 2;
  project: string;
  createdAt: number;
  shards: Array<{ name: string; foreignIds: ForeignIds | null; classicTables: string[]; tables: Record<string, number>; files: number; /** Bodies of `v.blob()` fields. */ blobs?: number; /** Files and bodies that its documents name, or that it lists, and whose bytes it did not have. */ missing?: string[]; /** Files that its documents name and that the app had deleted (`storage: { deleteInUse: "allow" }`). */ deleted?: string[]; /** `.replicated()` tables with rows here, which are copies and not in the export. */ copies?: string[]; /** Of those, the rows that the source did not have either: no shard of the export has them. */ unsourced?: Record<string, Unsourced> }>;
}

type ShardEntry = ExportManifest["shards"][number];

export async function exportEmber(o: { project: Project; target: ImportTarget; shards: string[]; out: string; log?: (l: string) => void }): Promise<ExportManifest> {
  const log = o.log ?? (() => {});
  if (!o.shards.length) throw new Error("ember export: no shard (pass --shard kind:key, repeatable, or --all)");
  const { project } = o;
  const admin = new AdminClient(o.target);
  // Written to `<out>.partial` and renamed when complete: a failed export never leaves a truncated zip at `out`.
  const partial = `${o.out}.partial`;
  const zip = new ZipWriter(partial);
  try {
    const manifest: ExportManifest = { format: EXPORT_FORMAT, version: 1, project: o.project.config.project, createdAt: Date.now(), shards: [] };
    const files = new Map<string, Array<{ entry: ShardEntry; id: string }>>();
    const bodies: Array<{ entry: ShardEntry; id: string; size: number }> = [];
    const lack = (entry: ShardEntry, id: string) => {
      (entry.missing ??= []).push(id);
      log(`warning: ${entry.name}: the shard does not have the bytes of ${id}, a file or the body of a v.blob() field: the export is without them`);
    };
    const copies = new LiveCopies(admin);
    /** The runtime says what its documents name, and gives a body by its id. */
    let says = false;
    let local: ((table: string, docs: readonly unknown[]) => string[]) | undefined;
    const pages = async function* (shard: string, table: string, count: (n: number) => void, o: { ids?: string[]; named?: Set<string>; deleted?: Set<string> } = {}) {
      let after = 0;
      for (;;) {
        const p = await admin.call<ImportExportPage>("GET", `/api/_ember/import/export?${new URLSearchParams({ shard, table, after: String(after), limit: "1000", blobs: "1", ...(o.ids ? { ids: o.ids.join(",") } : {}) })}`);
        count(p.docs.length);
        // (An older runtime does not say what they name: this project's schema does.)
        says ||= p.refs !== undefined;
        if (o.named) for (const id of p.refs ?? (local ??= await localRefs(project, log))(table, p.docs)) o.named.add(id);
        for (const id of p.deleted ?? []) {
          o.named?.delete(id);
          o.deleted?.add(id);
        }
        for (const d of p.docs) yield `${encodeJson(d)}\n`;
        if (p.next === null) return;
        after = p.next;
      }
    };
    for (const shard of [...new Set(o.shards)].sort()) {
      const meta = await admin.call<ImportMeta>("GET", `/api/_ember/import/meta?blobs=1&shard=${encodeURIComponent(shard)}`);
      const entry: ShardEntry = { name: shard, foreignIds: meta.foreignIds, classicTables: meta.classicTables, tables: {}, files: 0 };
      /** What the documents name and none of the lists below has. */
      const named = new Set<string>();
      /** What they name and the app has deleted (`DeleteInUse`): nothing is lacking. */
      const deleted = new Set<string>();
      for (const t of meta.tables) {
        if (!t.rows) continue;
        let n = 0;
        await zip.add(`shards/${b64url(shard)}/${t.name}/documents.jsonl`, pages(shard, t.name, (k) => (n += k), { named, deleted }));
        entry.tables[t.name] = n;
      }
      if (meta.projections?.length) log(`${shard}: ${meta.projections.join(", ")} left out: a projection's rows are other shards', and come back by themselves`);
      if (meta.copies?.length) log(`${shard}: ${meta.copies.join(", ")} left out: here they are copies, whose rows come from their source`);
      // (`<source>:<table>` has another source, and only its applier ever wrote it.)
      const copied = meta.copies?.filter((t) => !t.includes(":")) ?? [];
      if (copied.length) entry.copies = copied;
      for (const t of copied) {
        const u = await copies.check(shard, t);
        if (!u) continue;
        (entry.unsourced ??= {})[t] = u;
        log(unsourcedLine(shard, t, u, "they are not in the export"));
      }
      // (Also when it had none at first: a document that came since may name one.)
      if (meta.files || named.size) {
        let n = 0;
        const rows = pages(shard, "_storage", (k) => (n += k));
        const seen: string[] = [];
        const first = await rows.next();
        if (!first.done) {
          await zip.add(`shards/${b64url(shard)}/_storage/documents.jsonl`, (async function* () {
            for (let r: IteratorResult<string, void> = first; !r.done; r = await rows.next()) {
              seen.push(r.value);
              yield r.value;
            }
          })());
        }
        for (const line of seen) {
          const r = decodeJson(line) as ImportFileRow;
          named.delete(r.id);
          if (!r.sha256) continue;
          const same = files.get(r.sha256);
          if (same) same.push({ entry, id: r.id });
          else files.set(r.sha256, [{ entry, id: r.id }]);
        }
        entry.files = n;
      }
      // After the documents. Then what they name and the list has not, by its id: a body that was let go of since, and still has its row.
      if (meta.blobs || (says && named.size)) {
        let n = 0;
        const rows = (async function* () {
          if (meta.blobs) yield* pages(shard, "_blobs", (k) => (n += k));
          for (const ids = says ? [...named] : []; ids.length; ) yield* pages(shard, "_blobs", (k) => (n += k), { ids: ids.splice(0, IDS_PER_CALL), named, deleted });
        })();
        const first = await rows.next();
        if (!first.done) {
          await zip.add(`shards/${b64url(shard)}/_blobs/documents.jsonl`, (async function* () {
            for (let r: IteratorResult<string, void> = first; !r.done; r = await rows.next()) {
              const { id, size, bytes } = decodeJson(r.value) as ImportBody;
              named.delete(id);
              if (!bytes) bodies.push({ entry, id, size });
              yield r.value;
            }
          })());
          entry.blobs = n;
          manifest.version = 2;
        }
      }
      for (const id of named) lack(entry, id);
      if (deleted.size) entry.deleted = [...deleted].sort();
      manifest.shards.push(entry);
      log(`${shard}: ${Object.values(entry.tables).reduce((a, b) => a + b, 0)} documents, ${entry.files} files${entry.blobs ? `, ${entry.blobs} v.blob() bodies` : ""}`);
    }
    for (let i = 0; i < bodies.length; i += BODIES_AT_ONCE) {
      const some = bodies.slice(i, i + BODIES_AT_ONCE);
      const got = await Promise.all(some.map(({ entry, id, size }) => bodyOf(admin, entry.name, id, size)));
      for (const [k, { entry, id }] of some.entries()) {
        const bytes = got[k];
        if (bytes) await zip.add(`blobs/${b64url(entry.name)}/${id}`, bytes);
        else lack(entry, id);
      }
    }
    for (const [sha, has] of files) {
      // Each shard has an object of its own.
      let bytes: Uint8Array | null = null;
      for (const { entry, id } of has) if ((bytes = await bytesOf(admin, "files/content", entry.name, id))) break;
      if (bytes) await zip.add(`files/${sha}`, bytes);
      else for (const { entry, id } of has) lack(entry, id);
    }
    const alone = withoutSource(manifest);
    if (alone) log(alone);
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
const IDS_PER_CALL = 100;

/** What an export lacks, in words; null: nothing. */
export function exportLacks(m: ExportManifest): string | null {
  const some = m.shards.filter((s) => s.missing?.length);
  const files = some.length ? `it lacks ${some.map((s) => `${s.missing!.length} file(s) or v.blob() bodies of ${s.name}`).join(", ")} (named above, and in its ember-export.json)` : null;
  const all = [files, copiesLack(m.shards)].filter((x) => x !== null);
  return all.length ? `the export is not whole: ${all.join("; ")}` : null;
}

/**
 * What an export without `global:main` means for the copies that its shards had; null: it is in it, or there were none. (An export of an
 * earlier version names no copies: it has their rows.)
 */
function withoutSource(m: ExportManifest): string | null {
  if (m.shards.some((s) => s.name === REPLICATED_SOURCE)) return null;
  const tables = [...new Set(m.shards.flatMap((s) => s.copies ?? []))].sort();
  return tables.length ? `warning: ${REPLICATED_SOURCE} is not among the shards of the export, which has no row of ${tables.join(", ")} for that reason: ${tables.length === 1 ? "it is" : "they are"} .replicated(), and the shards have copies only` : null;
}

/** The files and bodies that documents name, by the schema of this project. */
async function localRefs(project: Project, log: (l: string) => void): Promise<(table: string, docs: readonly unknown[]) => string[]> {
  const manifest = await loadProjectCode(project).then((c) => (c.schema as { manifest?: SchemaManifest } | undefined)?.manifest, () => undefined);
  if (!manifest) log("warning: this runtime does not say which files its documents name, and ember/schema.ts could not be read: whether the export has them all is not known");
  return (table, docs) => {
    const t = manifest?.tables[table];
    return t ? docs.flatMap(refsOf(t.document)) : [];
  };
}

/** The bytes of a file or a body; null when the shard does not have them (its object was deleted). */
async function bytesOf(admin: AdminClient, path: "files/content" | "import/body", shard: string, id: string): Promise<Uint8Array | null> {
  try {
    return await admin.bytes(`/api/_ember/${path}?${new URLSearchParams({ shard, id })}`);
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}

async function bodyOf(admin: AdminClient, shard: string, id: string, size: number): Promise<Uint8Array | null> {
  const bytes = await bytesOf(admin, "import/body", shard, id);
  if (bytes && bytes.byteLength !== size) throw new Error(`${shard}: the body ${id} has ${bytes.byteLength} bytes and its row says ${size}`);
  return bytes;
}

/** `invalid`: per shard, the documents that its runs so far left out. (Absent in the file of an earlier version.) */
type ImportEmberState = { version: 1; zip: { path: string; size: number; mtimeMs: number }; url: string; done: Record<string, number>; finished: string[]; invalid?: Record<string, number> };

export interface EmberImportReport {
  shards: Array<{ name: string; documents: number; invalid: number; files: number; blobs: number; skippedTables: string[]; /** Its documents name files or bodies that it does not have: importing it again sends them again. */ missing?: true; /** Documents whose `_creationTime` another one had (`movedText`). */ moved?: number; /** Rows of `.replicated()` tables that the export has, or had, in this shard's copy and not at their source: not imported. */ unsourced?: Record<string, Unsourced> }>;
}

/** The documents that the shards refused, in words; null: none. */
export function invalidLack(shards: ReadonlyArray<{ name: string; invalid: number }>): string | null {
  const all = shards.filter((s) => s.invalid).map((s) => `${s.invalid} in ${s.name}`);
  return all.length ? `documents that the schema or the table's .shard() does not allow are left out (${all.slice(0, 10).join(", ")}${all.length > 10 ? ", ..." : ""}; named in the run that sent them)` : null;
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
    const documents = (shard: string, table: string) => zip.entry(`shards/${b64url(shard)}/${table}/documents.jsonl`);
    const rowsOf = async function* (shard: string, table: string): AsyncGenerator<{ _id: string }> {
      const entry = documents(shard, table);
      if (entry) for await (const text of zip.lines(entry)) yield decodeJson(text) as { _id: string };
    };
    /** The ids that each `.replicated()` table has at its source, in the export. */
    const sources = new Map<string, Set<string>>();
    const sourceOf = async (table: string): Promise<Set<string>> => {
      let ids = sources.get(table);
      if (!ids) {
        sources.set(table, (ids = new Set()));
        for await (const { _id } of rowsOf(REPLICATED_SOURCE, table)) ids.add(_id);
      }
      return ids;
    };
    const alone = withoutSource(manifest);
    if (alone) log(alone);
    for (const s of manifest.shards) {
      const r = { name: s.name, documents: 0, invalid: state.invalid?.[s.name] ?? 0, files: 0, blobs: 0, skippedTables: [] } as EmberImportReport["shards"][number];
      report.shards.push(r);
      const tables = Object.keys(s.tables).filter((t) => {
        if (local.tables[t] && !t.includes("$") && !isCopy(local, t, s.name)) return true;
        r.skippedTables.push(t);
        return false;
      });
      // `s.unsourced`: what the export saw. One made by an earlier version has the copies themselves, compared here. Said in every run: a
      // second one, with nothing left to do, brings those rows no more than the first.
      const held = { ...s.unsourced };
      for (const t of r.skippedTables) {
        if (t.includes(":") || !isCopy(local, t, s.name)) continue;
        const u = await unsourced(rowsOf(s.name, t), await sourceOf(t));
        if (u) held[t] = u;
      }
      for (const [t, u] of Object.entries(held)) log(unsourcedLine(s.name, t, u, "they are not imported"));
      if (Object.keys(held).length) r.unsourced = held;
      if (state.finished.includes(s.name)) continue;
      const projections = r.skippedTables.filter(isProjectionTable);
      if (projections.length) log(`${s.name}: ${projections.join(", ")} not imported: a projection's rows come back by themselves, from the index buckets`);
      // An export made before the runtime left them out has them. (`<source>:<table>`: no table of a schema has a colon in its name.)
      const copies = r.skippedTables.filter((t) => !isProjectionTable(t) && (t.includes(":") || isCopy(local, t, s.name)));
      if (copies.length) log(`${s.name}: ${copies.join(", ")} not imported: here they are copies, whose rows come from their source`);
      const own = r.skippedTables.filter((t) => !projections.includes(t) && !copies.includes(t));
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
        const entry = documents(s.name, t);
        if (!entry) continue;
        const from = state.done[key] ?? 0;
        let line = 0;
        let batch: string[] = [];
        let bytes = 0;
        const send = async () => {
          if (!batch.length) return;
          const body = `{"shard":${JSON.stringify(s.name)},"table":${JSON.stringify(t)},${o.strict ? '"strict":true,' : ""}"docs":[${batch.join(",")}]}`;
          const res = await admin.call<{ written: number; invalid: Array<{ id: string | null; message: string }> }>("POST", "/api/_ember/import/batch", new TextEncoder().encode(body), { "content-type": "application/json" });
          r.documents += res.written;
          if (res.invalid.length) {
            for (const x of res.invalid) log(`warning: ${s.name}: ${t} ${x.id ?? "?"} not imported: ${x.message}`);
            r.invalid += res.invalid.length;
            (state.invalid ??= {})[s.name] = r.invalid;
          }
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
      await sendDeleted(admin, s.name, s.deleted ?? []);
      const { missing, moved } = await finishImport(admin, s.name);
      if (moved) r.moved = moved;
      if (missing) {
        log(`warning: ${missing}`);
        r.missing = true;
        // Not finished: doing it again sends every body and file that the shard does not have, and no document.
        delete state.done[`${s.name}\u0000_blobs`];
      } else state.finished.push(s.name);
      save();
      log(`${s.name}: ${r.documents} documents, ${r.invalid ? `${r.invalid} invalid, ` : ""}${r.files} files${r.blobs ? `, ${r.blobs} v.blob() bodies` : ""}`);
      const text = movedText(moved);
      if (text) log(`${s.name}: ${text}`);
    }
    return report;
  } finally {
    await zip.close();
  }
}
