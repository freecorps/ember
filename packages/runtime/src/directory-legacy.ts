// `global:main`'s side of the bucketed shard catalog's migration (#218 slice 2, docs/design/catalog.md §9.2): the
// legacy phase (`dir_legacy`) and its root-first commits (V2), the copy of `_ember_shard_directory` into the buckets
// (rowid cursor, ≤ 32 RPCs per alarm invocation, quarantine), `legacyMirror` (the buckets' rows back into the legacy
// table, EE4) with the 3.5 GB freeze recorded root-first in the root (V5, DD7, EE15, FF4), and the legacy side of
// `registerShard` (the dual write's second half, the forward's synchronous write, V12).
//
// Everything here runs only under the slice-2 test flag (`DIR_TEST_FLAG`): without it `global:main` never leaves
// `global`, `legacyMirror` refuses and `registerShard` is today's. Pure SQL over the host's driver and meta, plus the
// RPCs the host passes in: no Cloudflare API, so the Shard owns the stubs (counted, PLAN D16).

import { bucketOf, DIR_PROTOCOL, EmberError, isDirBuckets, isDirIncarnation, negotiateDirProtocol, REPLICATED_SOURCE, type DirLayoutRecord, type SqlDriver, type UnavailableData } from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";
import { DIR_IMPORT_MAX, DIR_TEST_FLAG, dirTest, legacyRank, MIRROR_BATCH, type DirAnswer, type DirImportArgs, type DirLegacyAnswer, type DirRefusal, type DirRegisterArgs, type DirRegistered, type DirShardRow, type LegacyMirrorAnswer, type LegacyMirrorArgs, type LegacyPhase } from "./directory.ts";
import { DIRECTORY_TABLE, ensureBroadcastTables, upsertLegacyRow } from "./replicated.ts";

/** The mirror's size cap (§9.2, V5): 50% of the 7 GB alert. */
export const LEGACY_FREEZE_BYTES = 3_500_000_000;
const COPY_BATCH = 25_600;
const COPY_RPCS = 32;
const COPY_BACKOFF_MAX_MS = 60_000;
const QUARANTINE_RECHECK_MS = 86_400_000;
/** `GET /shards/quarantine`: entries per page, and the most recent drops listed. */
export const QUARANTINE_PAGE = 1000;
const DROPS_LISTED = 100;
/** A drop's recorded `caller` is cut to this many characters. */
export const CALLER_MAX = 200;
const QUARANTINE = "_ember_dir_quarantine";
const DROPS = "_ember_dir_quarantine_drops";
const QUARANTINE_DDL = [
  `CREATE TABLE IF NOT EXISTS ${QUARANTINE} (shard TEXT PRIMARY KEY, row_id INTEGER NOT NULL, registered_at INTEGER NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${DROPS} (id INTEGER PRIMARY KEY, shard TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, caller TEXT)`,
];

/** What `global:main` lends this module: its driver and meta, its size, and the directory RPCs (its counted stubs). */
export interface LegacyHost {
  db: Pick<SqlDriver, "exec" | "transaction">;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  databaseSize(): number;
  dirLegacy(a: { p: number; legacy?: LegacyPhase; frozenAt?: number; fence?: number }): Promise<DirLegacyAnswer>;
  /** `start`'s root calls (§9.1 step 2): the fence check with the restore records, then the fenced adoption. */
  rootStart(a: { p: number; fence?: number }): Promise<DirAnswer<{ restores: number; restoresLost: boolean }>>;
  adopt(a: { record: DirLayoutRecord; fence?: number }): Promise<DirAnswer<{ record: DirLayoutRecord }>>;
  /** A restore of `global:main` is reserved or pending (F6): `start` is refused meanwhile. */
  restoreBusy(): boolean;
  /** The lossy decision's local evidence (F7): `EMBER_REGISTRY` bound, and `global:main`'s own restore traces. */
  hasRegistry: boolean;
  restoreTraces(): boolean;
  bucket(b: number): {
    dirImport(a: DirImportArgs): Promise<DirAnswer<{ p: number; inserted: number; existing: number }>>;
    dirRegister(a: DirRegisterArgs): Promise<DirAnswer<DirRegistered>>;
    dirGet(a: { b: number; shard: string }): Promise<DirAnswer<{ row: DirShardRow | null }>>;
  };
  /** Runs the copy (`tick`) at `at` from the host's alarm. */
  wake(at: number): void;
  background(p: Promise<unknown>): void;
}

export interface QuarantineEntry {
  shard: string;
  rowId: number;
  registeredAt: number;
  at: number;
}
export interface QuarantineDrop {
  shard: string;
  at: number;
  reason: string;
  caller: string | null;
}

/** `GET /api/_ember/shards/migration`'s `global:main` half (the root's comes from `dirRootStatus`). */
export interface LegacyStatus {
  legacy: LegacyPhase;
  legacyFrozenAt: number | null;
  record: DirLayoutRecord | null;
  copy: { cursor: number; maxRowid: number; batchEnd: number | null };
  quarantined: number;
}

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

const unavailable = (message: string, reason: "directory" | "protocol" = "directory"): LegacyMirrorAnswer => ({ ok: false, code: "Unavailable", reason, message: `ember: ${message}` });

/** `registerShard`'s answer to a forward in `buckets` mode (§4.2): what the shard persists. */
export interface ForwardAck {
  registeredAt: number;
  gen: number;
  layout: DirLayoutRecord;
  legacy: LegacyPhase;
}

/** `start`'s answer (§9.1 step 2): refusals carry the admin error code the endpoint answers with. */
export type StartAnswer =
  | { ok: true; legacy: LegacyPhase; lossy: boolean; record: DirLayoutRecord }
  | { ok: false; code: "unavailable" | "bad_request" | "directory_busy" | "directory_fenced" | "directory_unavailable"; message: string };

export class LegacyCatalog {
  /** The root-first commit in flight (V2: at most one), and whether this boot read the root's freeze (FF4, §4.6). */
  private inflight: Promise<boolean> | null = null;
  /** Freeze proposals queued or in flight (EE15: the only round trip a registration does not wait out). */
  private freezing = 0;
  private freezeRead = false;
  /** The freeze read in flight, shared by every caller that needs it (§4.6 m9: each is refused if it fails). */
  private freezeReading: Promise<boolean> | null = null;
  private backoff = 0;

  constructor(private readonly host: LegacyHost) {}

  get phase(): LegacyPhase {
    return DIR_TEST_FLAG ? ((this.host.getMeta("dir_legacy") as LegacyPhase | null) ?? "global") : "global";
  }
  private get frozenAt(): number | null {
    const v = this.host.getMeta("dir_frozen_at");
    return v === null ? null : Number(v);
  }
  private get record(): DirLayoutRecord | null {
    const v = this.host.getMeta("dir_record");
    return v === null ? null : (JSON.parse(v) as DirLayoutRecord);
  }
  private get cursor(): number {
    return Number(this.host.getMeta("dir_copy_cursor") ?? 0);
  }
  private maxRowid(): number {
    if (!this.hasTable(DIRECTORY_TABLE)) return 0;
    return Number(this.host.db.exec(`SELECT MAX(rowid) AS m FROM ${DIRECTORY_TABLE}`).rows[0]?.m ?? 0);
  }
  private hasTable(name: string): boolean {
    return this.host.db.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).rows.length > 0;
  }

  /**
   * The proposal (`legacy`, the freeze) a root-first call sent that no commit of the root's answer has acked yet,
   * persisted before the send: the root may have merged it (a crash, a lost answer, or an older instance's call still
   * on its way), so every later call carries it until one commits (V2, §9.2). Empty when nothing is pending. A
   * `legacy` raise keeps the fence of the call that proposed it (`start`'s `copying`, §4.1 rule 3): a replay carries
   * it, so a root whose fence another holder raised meanwhile refuses the raise instead of taking it unfenced.
   */
  private pending(): { legacy?: LegacyPhase; frozenAt?: number; fence?: number } {
    const v = this.host.getMeta("dir_root_pending");
    if (v === null) return {};
    const p = ((): { legacy?: unknown; frozenAt?: unknown; fence?: unknown } | null => {
      try {
        return JSON.parse(v) as { legacy?: unknown; frozenAt?: unknown; fence?: unknown } | null;
      } catch {
        return null;
      }
    })();
    const legacy = legacyRank(p?.legacy) > 0 ? { legacy: p!.legacy as LegacyPhase } : {};
    const fence = legacy.legacy !== undefined && Number.isSafeInteger(p?.fence) && (p!.fence as number) >= 1 ? { fence: p!.fence as number } : {};
    return { ...legacy, ...(Number.isSafeInteger(p?.frozenAt) ? { frozenAt: p!.frozenAt as number } : {}), ...fence };
  }

  /**
   * A root-first commit (V2, DD7), one at a time: the root merges the proposal (`legacy` by maximum, the freeze by the
   * earliest time) and answers its values, which `global:main` then commits; with `global:main`'s own values as the
   * proposal it is the read back (§4.6) that also pushes them to a reset root. Every call also carries the pending
   * proposal (above), so the commit that clears it covers whatever the root may have merged. False when the root did
   * not ack.
   */
  private rootFirst(proposal: { legacy?: LegacyPhase; frozenAt?: number }, fence?: number): Promise<boolean> {
    const freeze = proposal.frozenAt !== undefined;
    if (freeze) this.freezing++;
    const run = (this.inflight ?? Promise.resolve(true)).then(async () => {
      try {
        const pending = this.pending();
        const fromPending = legacyRank(pending.legacy) > legacyRank(proposal.legacy);
        const legacy = fromPending ? pending.legacy : proposal.legacy;
        // The fence of the raise sent: this call's, or the pending raise's own when the replay carries that one.
        const sentFence = fromPending ? (pending.fence ?? fence) : fence;
        const raise = legacyRank(legacy) > legacyRank(this.phase);
        const frozenAt = pending.frozenAt === undefined ? proposal.frozenAt : proposal.frozenAt === undefined ? pending.frozenAt : Math.min(pending.frozenAt, proposal.frozenAt);
        if (legacy !== undefined || frozenAt !== undefined) {
          this.host.setMeta("dir_root_pending", JSON.stringify({ ...(legacy !== undefined ? { legacy } : {}), ...(frozenAt !== undefined ? { frozenAt } : {}), ...(legacy !== undefined && sentFence !== undefined ? { fence: sentFence } : {}) }));
        }
        const frozen = this.frozenAt;
        const callFence = raise ? sentFence : fence;
        const freezeArg = frozenAt !== undefined ? { frozenAt } : frozen !== null ? { frozenAt: frozen } : {};
        let ans = await this.host.dirLegacy({ p: DIR_PROTOCOL, legacy: raise ? legacy! : this.phase, ...freezeArg, ...(callFence !== undefined ? { fence: callFence } : {}) });
        if (!ans.ok && ans.code === "DirectoryFenced" && fromPending && raise) {
          // The replay of a fenced pending raise is refused for its fence, but an earlier call carrying it may have been
          // merged before its answer was lost (A7: the root must never stay ahead with nothing pending here). Read the
          // root back, unfenced and with no raise (the root's `legacy` accepts it), and commit what it answers.
          this.rootRefusal = ans;
          const back = await this.host.dirLegacy({ p: DIR_PROTOCOL, legacy: this.phase, ...freezeArg });
          if (back.ok) {
            this.commitRootAnswer(back);
            throw new Error(`${ans.code} (${ans.reason}): ${ans.message}; the root's state was read back`);
          }
          // The read back refused too: the root's state is unknown, so the pending raise stays (as when it throws).
          this.rootRefusal = back;
          throw new Error(`${ans.code} (${ans.reason}): ${ans.message}; the read back was refused: ${back.code} (${back.reason}): ${back.message}`);
        }
        if (!ans.ok) {
          this.rootRefusal = ans;
          // A refusal (no layout adopted, another protocol): the root merged nothing, so nothing this call carried is pending.
          this.host.deleteMeta("dir_root_pending");
          throw new Error(`${ans.code} (${ans.reason}): ${ans.message}`);
        }
        this.commitRootAnswer(ans);
        return true;
      } catch (e) {
        console.error("ember: shard catalog: the directory root did not ack global:main's legacy state", e);
        return false;
      } finally {
        if (freeze) this.freezing--;
      }
    });
    this.inflight = run;
    void run.then(() => {
      if (this.inflight === run) this.inflight = null;
    });
    return run;
  }

  /** Commits the root's ack of a root-first call (its phase and freeze, the record) and clears what was pending. */
  private commitRootAnswer(ans: Extract<Awaited<ReturnType<LegacyHost["dirLegacy"]>>, { ok: true }>): void {
    const before = legacyRank(this.phase);
    this.host.db.transaction(() => {
      if (legacyRank(ans.legacy) > legacyRank(this.phase)) this.host.setMeta("dir_legacy", ans.legacy);
      const f = this.frozenAt;
      if (ans.legacyFrozenAt !== null && (f === null || ans.legacyFrozenAt < f)) this.host.setMeta("dir_frozen_at", String(ans.legacyFrozenAt));
      if (this.host.getMeta("dir_record") === null) this.host.setMeta("dir_record", JSON.stringify(ans.record));
      this.host.deleteMeta("dir_root_pending");
    });
    this.freezeRead = true;
    // A phase committed or read back (a crash between the root's ack and the commit, V2): the copy runs, or checks it is done.
    if (legacyRank(this.phase) > before) this.host.wake(Date.now());
  }

  /** The root's last refusal of a root-first call (`start` tells a fenced ack from an unreachable root). */
  private rootRefusal: DirRefusal | null = null;
  /** `start`'s reservation (F6): set before its first await; `restorePrepare` of `global:main` is refused meanwhile. */
  starting = false;

  /**
   * `POST /shards/migration { start, n, incarnation, fence? }` (§9.1 step 2), under a reservation set before the first
   * await and refused while a restore of `global:main` is reserved or pending (F6): the root checks and raises the
   * fence before anything is recorded (n4); the lossy decision reads the root's restore records and `global:main`'s own
   * traces (F7; slice 5a records the `legacy` loss it decides, cause `flip:<incarnation>`); the root adopts the record
   * with the fence; then `copying`, root-first with the fence (V2). Idempotent: a re-run finds the record adopted and
   * `copying` committed. Refused without the test flag (inert until slice 6b's bucket-support marker).
   */
  async start(a: { n: number; incarnation: string; fence?: number }): Promise<StartAnswer> {
    if (!DIR_TEST_FLAG) return { ok: false, code: "unavailable", message: "ember: the bucketed catalog's migration is not available in this runtime" };
    if (!isDirBuckets(a?.n) || !isDirIncarnation(a?.incarnation)) return { ok: false, code: "bad_request", message: "start needs n (a power of two in 16..4096) and an incarnation" };
    if (a.fence !== undefined && (!Number.isSafeInteger(a.fence) || a.fence < 1)) return { ok: false, code: "bad_request", message: "a fence is a positive integer" };
    if (this.starting || this.host.restoreBusy()) return { ok: false, code: "directory_busy", message: "ember: a restore of global:main or another migration start is in progress; retry once it is done" };
    this.starting = true;
    try {
      const record: DirLayoutRecord = { layout: "buckets", n: a.n, incarnation: a.incarnation };
      const fence = a.fence !== undefined ? { fence: a.fence } : {};
      const refused = (r: DirRefusal): StartAnswer =>
        r.code === "DirectoryFenced" ? { ok: false, code: "directory_fenced", message: r.message } : { ok: false, code: r.reason === "layout" ? "bad_request" : "directory_unavailable", message: `${r.code} (${r.reason}): ${r.message}` };
      const checked = await this.host.rootStart({ p: DIR_PROTOCOL, ...fence });
      if (!checked.ok) return refused(checked);
      const lossy = !this.host.hasRegistry || checked.restores > 0 || checked.restoresLost || this.host.restoreTraces();
      const adopted = await this.host.adopt({ record, ...fence });
      if (!adopted.ok) return refused(adopted);
      if (this.phase === "global") {
        this.rootRefusal = null;
        if (!(await this.rootFirst({ legacy: "copying" }, a.fence))) {
          const r = this.rootRefusal as DirRefusal | null;
          return r ? refused(r) : { ok: false, code: "directory_unavailable", message: "ember: the directory root did not ack `copying`; retry" };
        }
      }
      this.host.wake(Date.now());
      return { ok: true, legacy: this.phase, lossy, record: adopted.record };
    } finally {
      this.starting = false;
    }
  }

  /**
   * At boot: a proposal the root may have acked before a crash is proposed again by the alarm (V2; a raised phase wakes the copy); from
   * `copying` on, a tail the copy has not reached (old code wrote it, F15), an unfinished phase, or the quarantine's
   * daily re-check (P1).
   */
  boot(): void {
    if (!DIR_TEST_FLAG) return;
    // The repair runs in the alarm (`tick`), so a root that is down is retried with the copy's backoff.
    if (this.host.getMeta("dir_root_pending") !== null) this.host.wake(Date.now());
    if (legacyRank(this.phase) < 1) return;
    if (this.phase === "copying" || this.host.getMeta("dir_copy_end") !== null || this.maxRowid() > this.cursor) this.host.wake(Date.now());
    else if (this.quarantinedCount() > 0) this.host.wake(Math.max(Date.now(), Number(this.host.getMeta("dir_quarantine_check") ?? 0)));
  }

  /**
   * A mirror batch's legacy write, if one may happen (§9.2): not after retirement (`retired`), not when the freeze is
   * recorded (`frozen`), while `retired` or the freeze is sent and unacked (pending), while a root-first commit is in flight or the freeze is unread in this boot and the root
   * cannot be read (EE15, FF4), nor at the size cap, where the first write to find it starts the freeze's root round
   * trip. The last checks and `apply` (the write) run in one synchronous section: an await between them would let the
   * freeze read commit `retired`, or another write cross the cap, after the check (CodeRabbit r4832167711, r4832167862).
   */
  private async writable(apply: () => LegacyMirrorAnswer): Promise<LegacyMirrorAnswer> {
    const stop = (): LegacyMirrorAnswer | null =>
      legacyRank(this.phase) >= legacyRank("retired") ? { ok: true, state: "retired" } : this.frozenAt === null ? null : { ok: true, state: "frozen", legacyFrozenAt: this.frozenAt };
    if (stop()) return stop()!;
    if (this.inflight) return unavailable("global:main's root-first commit is in flight; retry");
    if (!this.freezeRead && !(await this.readFreeze())) return stop() ?? unavailable("global:main cannot read the legacy freeze from the directory root; retry");
    // From here to `apply`, no await.
    if (stop()) return stop()!;
    if (this.inflight) return unavailable("global:main's root-first commit is in flight; retry");
    // `retired` sent and its answer lost: the root may hold it (as a pending freeze, FF4), so nothing is written until
    // the repair commits it (the next batch then gets `retired`).
    if (this.retiring()) return unavailable("global:main's retirement is not yet committed; retry");
    // The same for a freeze sent and its answer lost: the root may hold it (FF4), whatever the size reads now (a
    // smaller page count after deletes would pass the cap check), so nothing is written until the repair commits it
    // (the next batch then gets `frozen`) (CodeRabbit r4833585821).
    if (this.pending().frozenAt !== undefined) return unavailable("global:main's legacy freeze is not yet committed; retry");
    // A restore of `global:main` reserved during the freeze read above (F6): its rollback would undo this write, so the
    // batch stays with the bucket, as `legacyMirror` answers at entry (CodeRabbit r4838031011).
    if (this.host.restoreBusy()) return unavailable("a restore of global:main is in progress; retry");
    if (this.overCap()) return unavailable("global:main is recording the legacy freeze in the directory root; retry");
    return apply();
  }

  /** A `retired` proposal the root may have merged and `global:main` has not committed (`dir_root_pending`). */
  private retiring(): boolean {
    return legacyRank(this.pending().legacy) >= legacyRank("retired");
  }

  /** At the size cap (§9.2): true, and the first caller to find it starts the freeze's root round trip. */
  private overCap(): boolean {
    if (this.host.databaseSize() < (dirTest.freezeBytes ?? LEGACY_FREEZE_BYTES)) return false;
    this.host.background(this.rootFirst({ frozenAt: Date.now() }));
    return true;
  }

  /**
   * Whether a registration writes its legacy row before it acks (§4.2 V12, §5): always, but for the freeze, recorded,
   * in its own round trip (EE15), or sent and unacked (`unknown`, FF4). Any other root-first commit in
   * flight (a read, `copying`, `copied`) is waited out; a freeze that cannot be read refuses the registration (§4.6 m9);
   * after retirement, no legacy row (slice 3a+). The decision and `apply` (the write) run in one synchronous section:
   * an await between them would let a freeze read commit `retired`, or another registration's write cross the cap,
   * after the check (CodeRabbit r4832167711, r4832167862).
   */
  private async legacyWritable<T>(apply: (writes: boolean) => T): Promise<T> {
    for (;;) {
      // Every check below runs again after each await (`continue`), so the one that decides is in `apply`'s section.
      // Retired, or `retired` sent and unacked (pending: the root may hold it, as a pending freeze, FF4).
      if (legacyRank(this.phase) >= legacyRank("retired") || this.retiring()) return apply(false);
      // A freeze sent and not yet acked (pending) may be recorded in the root: a known `unknown` (FF4).
      if (this.frozenAt !== null || this.freezing || this.pending().frozenAt !== undefined) return apply(false);
      // A freeze read in flight is everyone's: its failure refuses every caller waiting on it at once (R4), instead
      // of each starting its own read behind the others.
      const reading = this.freezeRead ? null : this.freezeReading;
      if (!reading && this.inflight) {
        await this.inflight;
        continue;
      }
      if (!this.freezeRead) {
        if (await (reading ?? this.readFreeze())) continue;
        if (this.frozenAt !== null) return apply(false);
        throw new EmberError("Unavailable", "ember: global:main cannot read the legacy freeze from the directory root; retry", { reason: "directory" } satisfies UnavailableData);
      }
      return apply(!this.overCap());
    }
  }

  /** The freeze read (§4.6): one in flight at a time, joined by every caller that finds it so. */
  private readFreeze(): Promise<boolean> {
    if (this.freezeReading) return this.freezeReading;
    const read = this.rootFirst({});
    this.freezeReading = read;
    void read.then(() => {
      if (this.freezeReading === read) this.freezeReading = null;
    });
    return read;
  }

  /** Legacy rows in one transaction; the copy cursor follows them when it was at `max(rowid)` (§9.2). */
  private write(rows: Array<{ shard: string; registeredAt: number }>, also?: () => void): number {
    ensureBroadcastTables(this.host.db);
    return this.host.db.transaction(() => {
      // A rowid above the previous maximum is a new row: the transaction inserts after it, and nothing else writes the
      // table meanwhile (a DO runs one transaction at a time), so the rows it adds are exactly (max, new max].
      // One read of the maximum per batch; the new maximum is the highest rowid inserted.
      const max = this.maxRowid();
      const atMax = this.cursor >= max;
      let inserted = 0;
      let top = max;
      for (const r of rows) {
        const id = upsertLegacyRow(this.host.db, r.shard, r.registeredAt, max);
        if (id) (inserted++, (top = Math.max(top, id)));
      }
      if (atMax && inserted && legacyRank(this.phase) >= 1) this.host.setMeta("dir_copy_cursor", String(top));
      also?.();
      return inserted;
    });
  }

  /** `legacyMirror` (§9.2, P7): a bucket's batch into the legacy table, or why not (an answer, never an exception). */
  async mirror(a: LegacyMirrorArgs): Promise<LegacyMirrorAnswer> {
    if (!DIR_TEST_FLAG) return unavailable("this runtime takes no legacy mirror", "protocol");
    if (negotiateDirProtocol(a?.p) === null) return unavailable(`global:main serves directory protocol ${DIR_PROTOCOL}, not ${String(a?.p)}`, "protocol");
    const rows = a.rows as unknown;
    if (!Array.isArray(rows) || rows.length > MIRROR_BATCH) return unavailable(`a legacy mirror batch is an array of 0..${MIRROR_BATCH} rows`, "protocol");
    // Per row: a name this version refuses (a stricter `isValidShardName`, §9.2) is skipped and reported, never a
    // refusal of the batch, which would wedge the bucket's queue behind it. `global:main` is never in the catalog
    // (`dirRegister` and `dirImport` refuse it), so it is skipped too: a legacy row of it would wedge the copy.
    const valid = (r: { shard?: unknown; registeredAt?: unknown }) =>
      typeof r?.shard === "string" && isValidShardName(r.shard) && r.shard !== REPLICATED_SOURCE && Number.isSafeInteger(r.registeredAt) && (r.registeredAt as number) >= 0;
    const good = (rows as LegacyMirrorArgs["rows"]).filter(valid);
    const skipped = (rows as LegacyMirrorArgs["rows"]).filter((r) => !valid(r)).map((r) => String(r?.shard));
    // In every phase (buckets exist only once the root adopted a layout): the size cap holds from the first batch.
    return this.writable(() => ({ ok: true, state: "applied", applied: this.write(good), ...(skipped.length ? { skipped } : {}) }));
  }

  /**
   * `registerShard`'s legacy side (§4.2, §5): undefined is today's call (no flag, or `global` without a dual write).
   * Otherwise `register` runs the targets' half with the row written here: the dual write's time (the bucket's), or,
   * from `copying` on, a forward to the shard's bucket first (a refusal refuses the registration) and its time (V12).
   */
  async register(shard: string, dir: { registeredAt?: unknown } | undefined, targets: () => { registered: boolean; snapshot: boolean }): Promise<{ registered: boolean; snapshot: boolean; dir?: ForwardAck } | undefined> {
    // `global:main` is never in the catalog (the copy and the mirror skip it): its own registration stays today's no-op.
    if (!DIR_TEST_FLAG || !isValidShardName(shard) || shard === REPLICATED_SOURCE) return undefined;
    let at = Number.isSafeInteger(dir?.registeredAt) && (dir!.registeredAt as number) >= 0 ? (dir!.registeredAt as number) : undefined;
    let ack: ForwardAck | undefined;
    if (this.phase === "global") {
      // Today's path in `global` without a dual write (K2): before `copying` no shard holds the secret in production
      // (§9.1), so only a test layout reaches a freeze here.
      if (at === undefined) return undefined;
    } else if (at === undefined) {
      const rec = this.record;
      const b = rec ? bucketOf(shard, rec.n) : -1;
      const r = rec ? await this.host.bucket(b).dirRegister({ b, p: DIR_PROTOCOL, n: rec.n, incarnation: rec.incarnation, shard, forward: true }) : null;
      if (!r?.ok) throw new EmberError("Unavailable", `ember: global:main could not forward ${shard}'s registration to its bucket${r ? `: ${r.code} (${r.reason}) ${r.message}` : ""}; retry`, { reason: "directory" } satisfies UnavailableData);
      at = r.registeredAt;
      // The authoritative ack (§4.2): the layout, the root's `legacy` (the higher of the bucket's and this one's) and the
      // generation; the shard persists `dir_layout` from it.
      ack = { registeredAt: r.registeredAt, gen: r.gen, layout: r.layout, legacy: legacyRank(r.legacy) > legacyRank(this.phase) ? r.legacy! : this.phase };
    }
    // The dual write (also in `global`) and the forward: the row before the ack (V12), but for the freeze; after
    // retirement no legacy row (slice 3a+). The targets' half runs in the write's transaction either way.
    let out = { registered: false, snapshot: false };
    const row = { shard, registeredAt: at };
    const inserted = await this.legacyWritable((writes) =>
      this.write(writes ? [row] : [], () => {
        out = targets();
      }),
    );
    return { registered: inserted > 0, snapshot: out.snapshot, ...(ack ? { dir: ack } : {}) };
  }

  /**
   * The alarm's copy (§9.2): one batch of ~25,600 legacy rows by rowid, grouped by bucket into `dirImport` RPCs, at
   * most 32 per invocation (the last bucket done kept in meta; groups go in bucket order); the cursor advances only
   * once every group of the batch succeeded, with invalid names quarantined in the same transaction. Then `copied`,
   * root-first; then, daily, the quarantine's re-check. A pending root-first proposal is repaired first. A failure
   * backs off (1 s doubling to 60 s).
   */
  async tick(): Promise<void> {
    if (!DIR_TEST_FLAG) return;
    try {
      // A pending proposal first (V2): in any phase, `copying` included, which the copy below cannot see yet.
      if (this.host.getMeta("dir_root_pending") !== null && !(await this.rootFirst({}))) throw new Error("the root did not ack global:main's pending proposal");
      if (legacyRank(this.phase) < 1) return void (this.backoff = 0);
      const rec = this.record;
      if (!rec) return;
      if (await this.copyBatch(rec)) return this.host.wake(Date.now());
      if (this.phase === "copying" && !(await this.rootFirst({ legacy: "copied" }))) throw new Error("the root did not ack `copied`");
      const next = await this.recheckQuarantine(rec);
      this.backoff = 0;
      if (next !== null) this.host.wake(next);
    } catch (e) {
      console.error("ember: shard catalog: the legacy copy failed (retried)", e);
      this.backoff = Math.min(COPY_BACKOFF_MAX_MS, Math.max(1000, 2 * this.backoff));
      this.host.wake(Date.now() + this.backoff);
    }
  }

  /** One batch's RPCs of this invocation; true when the copy has more to do. */
  private async copyBatch(rec: DirLayoutRecord): Promise<boolean> {
    const { db } = this.host;
    if (!this.hasTable(DIRECTORY_TABLE)) return false;
    const cursor = this.cursor;
    let end = Number(this.host.getMeta("dir_copy_end") ?? 0);
    if (!end) {
      const limit = dirTest.copyBatch ?? COPY_BATCH;
      end = Number(db.exec(`SELECT MAX(rowid) AS m FROM (SELECT rowid FROM ${DIRECTORY_TABLE} WHERE rowid > ? ORDER BY rowid LIMIT ?)`, cursor, limit).rows[0]?.m ?? 0);
      if (end <= cursor) return false;
      this.host.setMeta("dir_copy_end", String(end));
    }
    const last = Number(this.host.getMeta("dir_copy_done") ?? -1);
    const groups = new Map<number, Array<{ shard: string; registeredAt: number }>>();
    const bad: QuarantineEntry[] = [];
    for (const r of db.exec(`SELECT rowid AS id, CAST(shard AS BLOB) AS raw, registered_at FROM ${DIRECTORY_TABLE} WHERE rowid > ? AND rowid <= ? ORDER BY rowid`, cursor, end).rows) {
      const shard = storedName(r.raw);
      const row = { shard, registeredAt: Number(r.registered_at) };
      if (!isValidShardName(shard)) bad.push({ ...row, rowId: Number(r.id), at: Date.now() });
      else if (bucketOf(shard, rec.n) > last) {
        const b = bucketOf(shard, rec.n);
        const group = groups.get(b);
        if (group) group.push(row);
        else groups.set(b, [row]);
      }
    }
    let rpcs = 0;
    for (const b of [...groups.keys()].sort((x, y) => x - y)) {
      const group = groups.get(b)!;
      const need = Math.ceil(group.length / DIR_IMPORT_MAX);
      if (rpcs + need > (dirTest.copyRpcs ?? COPY_RPCS)) return true;
      for (let i = 0; i < group.length; i += DIR_IMPORT_MAX, rpcs++) {
        const r = await this.host.bucket(b).dirImport({ b, p: DIR_PROTOCOL, n: rec.n, incarnation: rec.incarnation, rows: group.slice(i, i + DIR_IMPORT_MAX) });
        if (!r.ok) throw new Error(`dirImport to bucket ${b}: ${r.code} (${r.reason}) ${r.message}`);
      }
      this.host.setMeta("dir_copy_done", String(b));
    }
    db.transaction(() => {
      if (bad.length) for (const s of QUARANTINE_DDL) db.exec(s);
      for (const q of bad) db.exec(`INSERT OR IGNORE INTO ${QUARANTINE} (shard, row_id, registered_at, at) VALUES (?, ?, ?, ?)`, q.shard, q.rowId, q.registeredAt, q.at);
      this.host.setMeta("dir_copy_cursor", String(Math.max(end, this.cursor)));
      this.host.deleteMeta("dir_copy_end");
      this.host.deleteMeta("dir_copy_done");
    });
    return true;
  }

  /**
   * Daily (P1): an entry whose name is valid now and whose bucket holds it (it re-registered) leaves the quarantine.
   * 32 entries per invocation, by `row_id` from a persisted cursor, so every entry is checked; a failed bucket read
   * retries with the copy's backoff instead of waiting a day. Returns when to run again (null: nothing quarantined).
   */
  private async recheckQuarantine(rec: DirLayoutRecord): Promise<number | null> {
    if (!this.quarantinedCount()) return null;
    const due = Number(this.host.getMeta("dir_quarantine_check") ?? 0);
    if (Date.now() < due) return due;
    const after = Number(this.host.getMeta("dir_quarantine_after") ?? 0);
    // The stored bytes, decoded as the copy does: a lone surrogate read back as text is three U+FFFD, another key in
    // (usually) another bucket, so the entry would never be found there.
    const page = this.host.db.exec(`SELECT row_id, CAST(shard AS BLOB) AS raw FROM ${QUARANTINE} WHERE row_id > ? ORDER BY row_id LIMIT ?`, after, COPY_RPCS).rows.map((r) => ({ rowId: Number(r.row_id), shard: storedName(r.raw) }));
    const gone: number[] = [];
    for (const q of page) {
      if (!isValidShardName(q.shard)) continue;
      const b = bucketOf(q.shard, rec.n);
      const r = await this.host.bucket(b).dirGet({ b, shard: q.shard });
      if (!r.ok) throw new Error(`dirGet from bucket ${b}: ${r.code} (${r.reason}) ${r.message}`);
      if (r.row) gone.push(q.rowId);
    }
    const more = page.length === COPY_RPCS;
    this.host.db.transaction(() => {
      this.dropRows(gone, "re-registered", null);
      if (more) this.host.setMeta("dir_quarantine_after", String(page.at(-1)!.rowId));
      else {
        this.host.deleteMeta("dir_quarantine_after");
        this.host.setMeta("dir_quarantine_check", String(Date.now() + QUARANTINE_RECHECK_MS));
      }
    });
    return !this.quarantinedCount() ? null : more ? Date.now() : Number(this.host.getMeta("dir_quarantine_check"));
  }

  private quarantinedCount(): number {
    return this.hasTable(QUARANTINE) ? Number(this.host.db.exec(`SELECT COUNT(*) AS n FROM ${QUARANTINE}`).rows[0]?.n ?? 0) : 0;
  }

  /**
   * The quarantine (`GET /shards/quarantine`): entries by `row_id` after `after`, at most `limit` (≤ 1,000) and the
   * next cursor, and the 100 most recent drops; empty where the copy never quarantined.
   */
  quarantine(o: { after?: number; limit?: number } = {}): { entries: QuarantineEntry[]; drops: QuarantineDrop[]; next: number | null } {
    if (!this.hasTable(QUARANTINE)) return { entries: [], drops: [], next: null };
    const { db } = this.host;
    const limit = Math.min(QUARANTINE_PAGE, Math.max(1, Math.floor(Number(o.limit ?? QUARANTINE_PAGE)) || QUARANTINE_PAGE));
    const rows = db.exec(`SELECT shard, row_id, registered_at, at FROM ${QUARANTINE} WHERE row_id > ? ORDER BY row_id LIMIT ?`, Math.max(0, Math.floor(Number(o.after ?? 0)) || 0), limit + 1).rows;
    const entries = rows.slice(0, limit).map((r) => ({ shard: String(r.shard), rowId: Number(r.row_id), registeredAt: Number(r.registered_at), at: Number(r.at) }));
    const drops = db.exec(`SELECT shard, at, reason, caller FROM ${DROPS} ORDER BY id DESC LIMIT ?`, DROPS_LISTED).rows.reverse().map((r) => ({ shard: String(r.shard), at: Number(r.at), reason: String(r.reason), caller: r.caller === null ? null : String(r.caller) }));
    return { entries, drops, next: rows.length > limit ? entries.at(-1)!.rowId : null };
  }

  /**
   * Drops entries by the name `GET` listed (`prune --quarantined`, P1), each recorded with its time, reason and caller
   * (cut to 200 characters). Matched and deleted by `row_id`: a lone surrogate's stored bytes never equal the name read
   * back (three U+FFFD), so deleting by name would leave the entry in place.
   */
  drop(names: string[] | "all", reason: string, caller: string | null): string[] {
    if (!this.hasTable(QUARANTINE)) return [];
    const want = names === "all" ? null : new Set(names);
    return this.host.db.transaction(() => {
      const hit = this.host.db.exec(`SELECT row_id, shard FROM ${QUARANTINE} ORDER BY row_id`).rows.filter((r) => !want || want.has(String(r.shard)));
      return this.dropRows(hit.map((r) => Number(r.row_id)), reason, caller);
    });
  }

  private dropRows(rowIds: number[], reason: string, caller: string | null): string[] {
    const { db } = this.host;
    const now = Date.now();
    const who = caller === null ? null : caller.slice(0, CALLER_MAX);
    const out: string[] = [];
    for (const id of rowIds) {
      const shard = db.exec(`SELECT shard FROM ${QUARANTINE} WHERE row_id = ?`, id).rows[0]?.shard;
      if (shard === undefined) continue;
      // Copied in SQL, so the drop keeps the stored bytes.
      db.exec(`INSERT INTO ${DROPS} (shard, at, reason, caller) SELECT shard, ?, ?, ? FROM ${QUARANTINE} WHERE row_id = ?`, now, reason, who, id);
      db.exec(`DELETE FROM ${QUARANTINE} WHERE row_id = ?`, id);
      out.push(String(shard));
    }
    return out;
  }

  /** `global:main`'s half of `/shards/migration`: no write, and no read of a table that does not exist. */
  status(): LegacyStatus {
    const end = this.host.getMeta("dir_copy_end");
    return { legacy: this.phase, legacyFrozenAt: this.frozenAt, record: this.record, copy: { cursor: this.cursor, maxRowid: this.maxRowid(), batchEnd: end === null ? null : Number(end) }, quarantined: this.quarantinedCount() };
  }
}
