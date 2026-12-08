// `global:main`'s side of the bucketed shard catalog's migration (#218, docs/design/catalog.md §9): `start` (the lossy
// decision and the root's adoption of the layout record) and the copy of `_ember_shard_directory` into the buckets, one
// batch per call. Under planned downtime (D-53, D-56) the migration is an explicit CLI step with registrations paused:
// `global:main` keeps no migration state (no phase, no cursor, no quarantine), so a restore of it cannot bring one back;
// the CLI drives the copy and keeps its cursor and the names the copy cannot hold.
//
// `open` (§9.1 step 7: the lossy decision again, the W5 marker), `abort`, the verify's legacy side and the batched
// deletion after `open` (§9.2) are slice 4b2′'s.
//
// Everything here runs only under the slice-2 test flag (`DIR_TEST_FLAG`): without it every migration call refuses.
// Pure SQL over the host's driver, plus the RPCs the host passes in: no Cloudflare API, so the Shard owns the stubs
// (counted, PLAN D16).

import { bucketOf, DIR_PROTOCOL, DocSetHash, isDirBuckets, isDirIncarnation, wellFormed, type DirLayout, type DirLayoutRecord, type SqlDriver } from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";
import { DIR_IMPORT_MAX, DIR_TEST_FLAG, dirTest, type DirAnswer, type DirImportArgs, type DirRefusal } from "./directory.ts";
import { DIRECTORY_TABLE } from "./replicated.ts";

const COPY_BATCH = 25_600;
const COPY_RPCS = 32;
/** Buckets wiped per `abort` call (§9.1 "Abort"): ≤ 32 RPCs, like the verify's pages. */
const ABORT_BUCKETS = 32;

/** Legacy rows hashed per verify call (§9.1 step 6), and deleted per alarm turn after `open` (§9.2). */
export const VERIFY_BATCH = 20_000;
export const DELETE_BATCH = 10_000;

/** What `global:main` lends this module: its driver and the directory RPCs (its counted stubs). */
export interface LegacyHost {
  db: Pick<SqlDriver, "exec">;
  /** `start`'s root call (§9.1 step 2): the restore records the lossy decision reads. */
  rootStart(a: { p: number }): Promise<DirAnswer<{ restores: number; restoresLost: boolean; record: DirLayoutRecord | null }>>;
  adopt(a: { record: DirLayoutRecord; closed?: boolean }): Promise<DirAnswer<{ record: DirLayoutRecord }>>;
  /** `open`'s root call (§9.1 step 7): the record moves to `open`. */
  rootOpen(a: { incarnation: string }): Promise<DirAnswer<{ record: DirLayoutRecord }>>;
  /** `--abort`'s root call (§9.1 "Abort" step 2): the `closed` record is dropped. */
  rootAbort(a: { incarnation: string }): Promise<DirAnswer<{ aborted: true }>>;
  /** The layout secret this Worker version carries (`open` needs it deployed). */
  layout(): DirLayout | null;
  /** Writes the W5 marker (and `keep_legacy`) in `global:main`'s meta (§9.2); idempotent. */
  writeMarker(keepLegacy: boolean): void;
  /** Whether the marker is written, and `keep_legacy` (`--keep-legacy`) is set. */
  marker(): { moved: boolean; keepLegacy: boolean };
  /** Clears `keep_legacy` (`--drop-legacy`) and arms the deletion. */
  dropKeep(): void;
  /** A restore of `global:main` is reserved or pending (F6): `start` is refused meanwhile. */
  restoreBusy(): boolean;
  /** The lossy decision's local evidence (F7): `EMBER_REGISTRY` bound, and `global:main`'s own restore traces. */
  hasRegistry: boolean;
  restoreTraces(): boolean;
  bucket(b: number): {
    dirImport(a: DirImportArgs): Promise<DirAnswer<{ p: number; inserted: number; existing: number }>>;
    dirWipe(b: number): Promise<DirAnswer<{ wiped: number }>>;
  };
}

/** A legacy row the catalog cannot hold (a name today's `isValidShardName` refuses): returned by the copy, never stored. */
export interface QuarantinedRow {
  shard: string;
  rowId: number;
  registeredAt: number;
}

/** `GET /api/_ember/shards/migration`'s `global:main` half (the root's comes from `dirRootStatus`). */
export interface LegacyStatus {
  /** The legacy table's highest rowid (0 without the table). */
  maxRowid: number;
  /** The W5 marker is written (`open` ran here, §9.2): the environment is bucketed even with the root unreadable. */
  moved: boolean;
  /** `open` carried `keepLegacy`: the legacy table is kept until `--drop-legacy`. */
  keepLegacy: boolean;
}

/** `open`'s answer (§9.1 step 7): the lossy decision taken again, and the layout opened. */
export type OpenAnswer =
  | { ok: true; lossy: boolean; record: DirLayoutRecord; maxRowid: number }
  | { ok: false; code: "unavailable" | "bad_request" | "directory_busy" | "directory_unavailable" | "rowid_moved" | "not_deployed"; message: string };

/** One page of the verify's legacy side (§9.1 step 6): `next` is the rowid to continue after (null: done). */
export type VerifyAnswer =
  | { ok: true; count: number; sum: string; next: number | null; maxRowid: number; read: number; invalid: string[] }
  | { ok: false; code: "unavailable" | "bad_request"; message: string };

/**
 * Where a copy call starts (§9.2): after rowid `after`; with `end`, inside the batch `(after, end]` that an earlier call
 * opened, after its bucket groups up to `done` (both from that call's answer).
 */
export interface CopyArgs {
  n: number;
  incarnation: string;
  after: number;
  end?: number;
  done?: number;
}

/**
 * The copy's answer: `next` is where the next call starts (null: no row after `after`, the copy is done), and
 * `quarantined` the batch's rows the catalog cannot hold, once the batch is complete (a call that resumes a batch
 * reports them; a repeated call reports them again).
 */
export type CopyAnswer =
  | { ok: true; next: { after: number; end?: number; done?: number } | null; copied: number; quarantined: QuarantinedRow[] }
  | { ok: false; code: "unavailable" | "bad_request" | "directory_unavailable"; message: string };

/** `start`'s answer (§9.1 step 2): refusals carry the admin error code the endpoint answers with. */
export type StartAnswer =
  | { ok: true; lossy: boolean; record: DirLayoutRecord }
  | { ok: false; code: "unavailable" | "bad_request" | "directory_busy" | "directory_unavailable"; message: string };

/**
 * A legacy name as old code wrote it (§2): DO SQLite keeps a lone surrogate as its WTF-8 bytes, which read back as
 * text are three U+FFFD, so the copy reads the bytes; the bucket then stores the canonical form, `malformed = 1`.
 */
function wtf8(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; ) {
    const c = b[i]!;
    const len = c < 0x80 ? 1 : c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : 2;
    let cp = len === 1 ? c : c & (0x7f >> len);
    for (let k = 1; k < len; k++) cp = (cp << 6) | ((b[i + k] ?? 0x80) & 0x3f);
    s += String.fromCharCode(...(cp > 0xffff && cp <= 0x10ffff ? [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)] : [cp > 0x10ffff ? 0xfffd : cp]));
    i += len;
  }
  return s;
}

/** A name column read as `CAST(… AS BLOB)`, decoded (`wtf8`). */
const storedName = (raw: unknown): string => wtf8(raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer));

const isRowid = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export class LegacyCatalog {
  constructor(private readonly host: LegacyHost) {}

  private maxRowid(): number {
    if (!this.hasTable(DIRECTORY_TABLE)) return 0;
    return Number(this.host.db.exec(`SELECT MAX(rowid) AS m FROM ${DIRECTORY_TABLE}`).rows[0]?.m ?? 0);
  }
  private hasTable(name: string): boolean {
    return this.host.db.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).rows.length > 0;
  }

  /**
   * `POST /shards/migration { start, n, incarnation }` (§9.1 step 2), refused while a restore of `global:main` is
   * reserved or pending (F6). The lossy decision reads the root's restore records and `global:main`'s own traces (F7;
   * slice 5a records the `legacy` loss it decides, cause `flip:<incarnation>`); then the root adopts the record.
   * Idempotent: a re-run finds the record adopted. Writes nothing in `global:main`. Refused without the test flag
   * (inert until slice 6b's bucket-support marker).
   *
   * A restore of `global:main` prepared while `start` waits on the root (the input gate is open during each RPC) is
   * refused for `start` too: `restoreBusy` is checked again after each wait, so the lossy decision never answers on
   * restore records read before that restore was recorded. A re-run, once the restore is done, reads it at the root.
   */
  async start(a: { n: number; incarnation: string }): Promise<StartAnswer> {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    if (!isDirBuckets(a?.n) || !isDirIncarnation(a?.incarnation)) return { ok: false, code: "bad_request", message: "start needs n (a power of two in 16..4096) and an incarnation" };
    const busy: StartAnswer = { ok: false, code: "directory_busy", message: "ember: a restore of global:main is in progress; retry once it is done" };
    if (this.host.restoreBusy()) return busy;
    const record: DirLayoutRecord = { layout: "buckets", n: a.n, incarnation: a.incarnation };
    const refused = (r: DirRefusal): StartAnswer => ({ ok: false, code: r.reason === "layout" ? "bad_request" : "directory_unavailable", message: `${r.code} (${r.reason}): ${r.message}` });
    const checked = await this.host.rootStart({ p: DIR_PROTOCOL });
    if (!checked.ok) return refused(checked);
    if (this.host.restoreBusy()) return busy;
    const lossy = !this.host.hasRegistry || checked.restores > 0 || checked.restoresLost || this.host.restoreTraces();
    const adopted = await this.host.adopt({ record, closed: true });
    if (!adopted.ok) return refused(adopted);
    if (this.host.restoreBusy()) return busy;
    return { ok: true, lossy, record: adopted.record };
  }

  /**
   * One call of the copy (§9.2), driven by the CLI: a batch of ≤ 25,600 legacy rows by rowid after `after` (the batch's
   * end `end` fixed by the call that opens it), grouped by bucket into `dirImport` RPCs in bucket order, at most 32 per
   * call. A call that reaches the cap answers where the next one resumes (the last bucket group done); the batch is
   * complete once every group is in its bucket, and the next call starts after `end`. `dirImport` is the `MIN` upsert,
   * so a call repeated after a lost answer or a failure writes nothing twice. Names the catalog cannot hold are
   * returned, never stored.
   */
  async copy(a: CopyArgs): Promise<CopyAnswer> {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    if (!isDirBuckets(a?.n) || !isDirIncarnation(a?.incarnation)) return { ok: false, code: "bad_request", message: "copy needs n (a power of two in 16..4096) and an incarnation" };
    if (!isRowid(a.after) || (a.end !== undefined && !(isRowid(a.end) && a.end > a.after)) || (a.done !== undefined && !(a.end !== undefined && Number.isSafeInteger(a.done) && a.done >= 0 && a.done < a.n))) {
      return { ok: false, code: "bad_request", message: "copy takes after (a rowid), and end (> after) with an optional done (a bucket below n) to resume a batch" };
    }
    const { db } = this.host;
    if (!this.hasTable(DIRECTORY_TABLE)) return { ok: true, next: null, copied: 0, quarantined: [] };
    let end = a.end;
    if (end === undefined) {
      end = Number(db.exec(`SELECT MAX(rowid) AS m FROM (SELECT rowid FROM ${DIRECTORY_TABLE} WHERE rowid > ? ORDER BY rowid LIMIT ?)`, a.after, dirTest.copyBatch ?? COPY_BATCH).rows[0]?.m ?? 0);
      if (end <= a.after) return { ok: true, next: null, copied: 0, quarantined: [] };
    }
    const last = a.done ?? -1;
    const groups = new Map<number, Array<{ shard: string; registeredAt: number }>>();
    const bad: QuarantinedRow[] = [];
    for (const r of db.exec(`SELECT rowid AS id, CAST(shard AS BLOB) AS raw, registered_at FROM ${DIRECTORY_TABLE} WHERE rowid > ? AND rowid <= ? ORDER BY rowid`, a.after, end).rows) {
      const shard = storedName(r.raw);
      const row = { shard, registeredAt: Number(r.registered_at) };
      if (!isValidShardName(shard)) bad.push({ ...row, rowId: Number(r.id) });
      else if (bucketOf(shard, a.n) > last) {
        const b = bucketOf(shard, a.n);
        const group = groups.get(b);
        if (group) group.push(row);
        else groups.set(b, [row]);
      }
    }
    let rpcs = 0;
    let copied = 0;
    let done = last;
    for (const b of [...groups.keys()].sort((x, y) => x - y)) {
      const group = groups.get(b)!;
      const need = Math.ceil(group.length / DIR_IMPORT_MAX);
      // A group that would cross the cap goes to the next call; the first group of a call always runs.
      if (rpcs > 0 && rpcs + need > (dirTest.copyRpcs ?? COPY_RPCS)) return { ok: true, next: { after: a.after, end, done }, copied, quarantined: [] };
      for (let i = 0; i < group.length; i += DIR_IMPORT_MAX, rpcs++) {
        const r = await this.host.bucket(b).dirImport({ b, p: DIR_PROTOCOL, n: a.n, incarnation: a.incarnation, rows: group.slice(i, i + DIR_IMPORT_MAX) });
        if (!r.ok) return { ok: false, code: r.reason === "layout" ? "bad_request" : "directory_unavailable", message: `dirImport to bucket ${b}: ${r.code} (${r.reason}) ${r.message}` };
      }
      copied += group.length;
      done = b;
    }
    return { ok: true, next: { after: end }, copied, quarantined: bad };
  }

  /** `global:main`'s half of `/shards/migration`: no write, and no read of a table that does not exist. */
  status(): LegacyStatus {
    return { maxRowid: this.maxRowid(), ...this.host.marker() };
  }

  /**
   * `POST /shards/migration { open, maxRowid, keepLegacy? }` (§9.1 step 7), the only irreversible step. It takes the
   * lossy decision again, as `start` did (#348 M1: a restore of `global:main` anywhere between `start` and `open` is
   * seen, from the root's durable restore records), refuses while a restore is reserved or pending, refuses unless the
   * layout secret is deployed here and the legacy table's `max(rowid)` is still the one the CLI verified (the CLI then
   * copies the tail and verifies again); then the W5 marker is written and the root moves to `open`. Idempotent.
   */
  async open(a: { incarnation: string; maxRowid: number; keepLegacy?: boolean }): Promise<OpenAnswer> {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    if (!isDirIncarnation(a?.incarnation) || !isRowid(a.maxRowid) || (a.keepLegacy !== undefined && typeof a.keepLegacy !== "boolean")) return { ok: false, code: "bad_request", message: "open takes the migration's incarnation, maxRowid (the verified max rowid) and an optional keepLegacy" };
    const layout = this.host.layout();
    if (!layout) return { ok: false, code: "not_deployed", message: "ember: this Worker version carries no EMBER_DIR_LAYOUT: deploy the layout secret (migrate's step 4) before open" };
    if (layout.incarnation !== a.incarnation) return { ok: false, code: "bad_request", message: `ember: the deployed layout is incarnation ${layout.incarnation}, not ${a.incarnation}: another run's open` };
    const busy: OpenAnswer = { ok: false, code: "directory_busy", message: "ember: a restore of global:main is in progress; retry once it is done" };
    // A re-sent `open` (the CLI crashed after it, or the root's answer was lost) finds the marker: it only moves the root
    // to `open` again (idempotent there), even once the alarm deleted rows or a restore of the open environment began.
    const reopen = this.host.marker().moved;
    if (!reopen && this.host.restoreBusy()) return busy;
    const refused = (r: DirRefusal): OpenAnswer => ({ ok: false, code: r.reason === "layout" ? "bad_request" : "directory_unavailable", message: `${r.code} (${r.reason}): ${r.message}` });
    const checked = await this.host.rootStart({ p: DIR_PROTOCOL });
    if (!checked.ok) return refused(checked);
    const lossy = !this.host.hasRegistry || checked.restores > 0 || checked.restoresLost || this.host.restoreTraces();
    if (!reopen) {
      if (this.host.restoreBusy()) return busy;
      // The irreversible marker only for the layout the root adopted (a secret naming another refuses, nothing written).
      const held = checked.record;
      if (!held || held.layout !== "buckets" || held.n !== layout.n || held.incarnation !== layout.incarnation) {
        return { ok: false, code: "bad_request", message: `ember: the directory root holds ${held ? `n = ${held.n}, incarnation ${held.incarnation}` : "no layout"}, not the deployed secret's n = ${layout.n}, incarnation ${layout.incarnation}` };
      }
      const now = this.maxRowid();
      if (now !== a.maxRowid) return { ok: false, code: "rowid_moved", message: `ember: the legacy table's max rowid is ${now}, not the verified ${a.maxRowid}: copy the tail and verify again` };
      // The marker first, while the root is still `closed`: no restore of global:main can be prepared then (the root
      // refuses it), so nothing lands between the checks above and the marker. The root's `open` follows; a failure there
      // leaves the marker, and the CLI's re-sent `open` takes the branch above.
      this.host.writeMarker(a.keepLegacy === true);
    }
    const opened = await this.host.rootOpen({ incarnation: layout.incarnation });
    if (!opened.ok) return refused(opened);
    return { ok: true, lossy, record: opened.record, maxRowid: a.maxRowid };
  }

  /**
   * `POST /shards/migration { abort, incarnation, n, from? }` (§9.1 "Abort" steps 2 and 3, #351 B1/M2): the root drops its
   * `closed` record (idempotent: a root that holds none is aborted), then buckets `from..from+31` drop what the copy
   * wrote (`dirWipe`, refused by a bucket while the root holds a layout). `next`: the next bucket, null when done.
   */
  async abort(a: { incarnation: string; n: number; from?: number }): Promise<{ ok: true; next: number | null } | { ok: false; code: "unavailable" | "bad_request" | "directory_unavailable" | "directory_open"; message: string }> {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    const from = a?.from ?? 0;
    if (!isDirIncarnation(a?.incarnation) || !isDirBuckets(a.n) || !Number.isSafeInteger(from) || from < 0 || from >= a.n) return { ok: false, code: "bad_request", message: "abort takes the migration's incarnation, its n and an optional from (a bucket below n)" };
    if (this.host.marker().moved) return { ok: false, code: "directory_open", message: "ember: the migration is open: there is no rollback to the global layout after open" };
    const r = await this.host.rootAbort({ incarnation: a.incarnation });
    if (!r.ok) return { ok: false, code: r.reason === "open" ? "directory_open" : r.reason === "layout" ? "bad_request" : "directory_unavailable", message: `${r.code} (${r.reason}): ${r.message}` };
    const end = Math.min(a.n, from + ABORT_BUCKETS);
    for (let b = from; b < end; b++) {
      const w = await this.host.bucket(b).dirWipe(b);
      if (!w.ok) return { ok: false, code: "directory_unavailable", message: `bucket ${b}: ${w.code} (${w.reason}) ${w.message}` };
    }
    return { ok: true, next: end < a.n ? end : null };
  }

  /** `POST /shards/migration { dropLegacy }` (§9.2, `migrate --drop-legacy`): the batched deletion starts. */
  dropLegacy(): { ok: true } | { ok: false; code: "unavailable" | "bad_request"; message: string } {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    if (!this.host.marker().moved) return { ok: false, code: "bad_request", message: "ember: the migration is not open here: there is no legacy table to drop yet" };
    this.host.dropKeep();
    return { ok: true };
  }

  /**
   * `GET /shards/migration/verify` (§9.1 step 6), the legacy side, one page by rowid: `DocSetHash` over
   * `{ shard: toWellFormed(name), registeredAt }` of every row whose name the catalog can hold (quarantined names are
   * skipped, as the copy skipped them). Read-only.
   */
  verify(a: { after: number }): VerifyAnswer {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    if (!isRowid(a?.after)) return { ok: false, code: "bad_request", message: "verify takes after (a rowid)" };
    const maxRowid = this.maxRowid();
    const h = new DocSetHash();
    if (!maxRowid) return { ok: true, count: 0, sum: h.sum, next: null, maxRowid, read: 0, invalid: [] };
    let last = a.after;
    let rows = 0;
    const invalid: string[] = [];
    for (const r of this.host.db.exec(`SELECT rowid AS id, CAST(shard AS BLOB) AS raw, registered_at FROM ${DIRECTORY_TABLE} WHERE rowid > ? ORDER BY rowid LIMIT ?`, a.after, VERIFY_BATCH).rows) {
      const shard = storedName(r.raw);
      last = Number(r.id);
      rows++;
      if (isValidShardName(shard)) h.add({ shard: wellFormed(shard), registeredAt: Number(r.registered_at) });
      else invalid.push(shard);
    }
    return { ok: true, count: h.count, sum: h.sum, next: rows === VERIFY_BATCH ? last : null, maxRowid, read: rows, invalid };
  }

  /**
   * One turn of the legacy table's deletion (§9.2): once the marker is written and `keep_legacy` is not set, ≤ 10,000
   * rows by rowid. Returns whether rows remain (the alarm runs it again at once). Only space reclamation: nothing in a
   * bucketed environment reads the table.
   */
  deleteBatch(): boolean {
    const m = this.host.marker();
    if (!m.moved || m.keepLegacy || !this.hasTable(DIRECTORY_TABLE)) return false;
    this.host.db.exec(`DELETE FROM ${DIRECTORY_TABLE} WHERE rowid IN (SELECT rowid FROM ${DIRECTORY_TABLE} ORDER BY rowid LIMIT ?)`, dirTest.deleteBatch ?? DELETE_BATCH);
    return this.host.db.exec(`SELECT 1 AS x FROM ${DIRECTORY_TABLE} LIMIT 1`).rows.length > 0;
  }
}
