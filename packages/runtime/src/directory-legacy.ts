// `global:main`'s side of the bucketed shard catalog's migration (#218, docs/design/catalog.md §9): `start` (the lossy
// decision and the root's adoption of the layout record) and the copy of `_ember_shard_directory` into the buckets, one
// batch per call. Under planned downtime (D-53, D-56) the migration is an explicit CLI step with registrations paused:
// `global:main` keeps no migration state (no phase, no cursor, no quarantine), so a restore of it cannot bring one back;
// the CLI drives the copy and keeps its cursor and the names the copy cannot hold.
//
// Everything here runs only under the slice-2 test flag (`DIR_TEST_FLAG`): without it `start` and the copy refuse.
// Pure SQL over the host's driver, plus the RPCs the host passes in: no Cloudflare API, so the Shard owns the stubs
// (counted, PLAN D16).

import { bucketOf, DIR_PROTOCOL, isDirBuckets, isDirIncarnation, type DirLayoutRecord, type SqlDriver } from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";
import { DIR_IMPORT_MAX, DIR_TEST_FLAG, dirTest, type DirAnswer, type DirImportArgs, type DirRefusal } from "./directory.ts";
import { DIRECTORY_TABLE } from "./replicated.ts";

const COPY_BATCH = 25_600;
const COPY_RPCS = 32;

/** What `global:main` lends this module: its driver and the directory RPCs (its counted stubs). */
export interface LegacyHost {
  db: Pick<SqlDriver, "exec">;
  /** `start`'s root call (§9.1 step 2): the restore records the lossy decision reads. */
  rootStart(a: { p: number }): Promise<DirAnswer<{ restores: number; restoresLost: boolean }>>;
  adopt(a: { record: DirLayoutRecord }): Promise<DirAnswer<{ record: DirLayoutRecord }>>;
  /** A restore of `global:main` is reserved or pending (F6): `start` is refused meanwhile. */
  restoreBusy(): boolean;
  /** The lossy decision's local evidence (F7): `EMBER_REGISTRY` bound, and `global:main`'s own restore traces. */
  hasRegistry: boolean;
  restoreTraces(): boolean;
  bucket(b: number): {
    dirImport(a: DirImportArgs): Promise<DirAnswer<{ p: number; inserted: number; existing: number }>>;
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
}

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
    const adopted = await this.host.adopt({ record });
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
    return { maxRowid: this.maxRowid() };
  }
}
