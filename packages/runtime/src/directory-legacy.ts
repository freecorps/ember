// `global:main`'s side of the bucketed shard catalog's migration (#218 slice 2, docs/design/catalog.md §9.2): the
// legacy phase (`dir_legacy`) and its root-first commits (V2), the copy of `_ember_shard_directory` into the buckets
// (rowid cursor, ≤ 32 RPCs per alarm invocation, quarantine), `legacyMirror` (the buckets' rows back into the legacy
// table, EE4) with the 3.5 GB freeze recorded root-first in the root (V5, DD7, EE15, FF4), and the legacy side of
// `registerShard` (the dual write's second half, the forward's synchronous write, V12).
//
// Everything here runs only under the slice-2 test flag (`DIR_TEST_FLAG`): without it `global:main` never leaves
// `global`, `legacyMirror` refuses and `registerShard` is today's. Pure SQL over the host's driver and meta, plus the
// RPCs the host passes in: no Cloudflare API, so the Shard owns the stubs (counted, PLAN D16).

import { bucketOf, DIR_PROTOCOL, EmberError, negotiateDirProtocol, type DirLayoutRecord, type SqlDriver, type UnavailableData } from "@freecorps/ember-server";
import { isValidShardName } from "./config.ts";
import { DIR_IMPORT_MAX, DIR_TEST_FLAG, dirTest, legacyRank, MIRROR_BATCH, type DirAnswer, type DirImportArgs, type DirLegacyAnswer, type DirRegisterArgs, type DirRegistered, type DirShardRow, type LegacyMirrorAnswer, type LegacyMirrorArgs, type LegacyPhase } from "./directory.ts";
import { DIRECTORY_TABLE, ensureBroadcastTables, upsertLegacyRow } from "./replicated.ts";

/** The mirror's size cap (§9.2, V5): 50% of the 7 GB alert. */
export const LEGACY_FREEZE_BYTES = 3_500_000_000;
const COPY_BATCH = 25_600;
const COPY_RPCS = 32;
const COPY_BACKOFF_MAX_MS = 60_000;
const QUARANTINE_RECHECK_MS = 86_400_000;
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
  dirLegacy(a: { p: number; legacy?: LegacyPhase; frozenAt?: number }): Promise<DirLegacyAnswer>;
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

const unavailable = (message: string, reason: "directory" | "protocol" = "directory"): LegacyMirrorAnswer => ({ ok: false, code: "Unavailable", reason, message: `ember: ${message}` });

export class LegacyCatalog {
  /** The root-first commit in flight (V2: at most one), and whether this boot read the root's freeze (FF4, §4.6). */
  private inflight: Promise<boolean> | null = null;
  private freezeRead = false;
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
   * A root-first commit (V2, DD7), one at a time: the root merges the proposal (`legacy` by maximum, the freeze by the
   * earliest time) and answers its values, which `global:main` then commits; with `global:main`'s own values as the
   * proposal it is the read back (§4.6) that also pushes them to a reset root. False when the root did not ack.
   */
  private rootFirst(proposal: { legacy?: LegacyPhase; frozenAt?: number }): Promise<boolean> {
    const run = (this.inflight ?? Promise.resolve(true)).then(async () => {
      try {
        const frozen = this.frozenAt;
        const ans = await this.host.dirLegacy({ p: DIR_PROTOCOL, legacy: proposal.legacy ?? this.phase, ...(proposal.frozenAt !== undefined ? { frozenAt: proposal.frozenAt } : frozen !== null ? { frozenAt: frozen } : {}) });
        if (!ans.ok) throw new Error(`${ans.code} (${ans.reason}): ${ans.message}`);
        const before = legacyRank(this.phase);
        this.host.db.transaction(() => {
          if (legacyRank(ans.legacy) > legacyRank(this.phase)) this.host.setMeta("dir_legacy", ans.legacy);
          const f = this.frozenAt;
          if (ans.legacyFrozenAt !== null && (f === null || ans.legacyFrozenAt < f)) this.host.setMeta("dir_frozen_at", String(ans.legacyFrozenAt));
          if (this.host.getMeta("dir_record") === null) this.host.setMeta("dir_record", JSON.stringify(ans.record));
        });
        this.freezeRead = true;
        // A phase committed or read back (a crash between the root's ack and the commit, V2): the copy runs, or checks it is done.
        if (legacyRank(this.phase) > before) this.host.wake(Date.now());
        return true;
      } catch (e) {
        console.error("ember: shard catalog: the directory root did not ack global:main's legacy state", e);
        return false;
      }
    });
    this.inflight = run;
    void run.then(() => {
      if (this.inflight === run) this.inflight = null;
    });
    return run;
  }

  /**
   * @internal Test scaffolding (slice 4a1's `start` replaces it): `copying`, root-first, once the root adopted a
   * layout. Refused without the test flag.
   */
  async start(): Promise<{ ok: boolean; legacy: LegacyPhase }> {
    if (!DIR_TEST_FLAG) throw new EmberError("Unavailable", "ember: the bucketed catalog's migration is not available in this runtime", { reason: "protocol" } satisfies UnavailableData);
    const ok = this.phase !== "global" || (await this.rootFirst({ legacy: "copying" }));
    if (ok) this.host.wake(Date.now());
    return { ok, legacy: this.phase };
  }

  /** At boot (F15): from `copying` on, a tail the copy has not reached (old code wrote it) or an unfinished phase. */
  boot(): void {
    if (legacyRank(this.phase) < 1) return;
    if (this.phase === "copying" || this.host.getMeta("dir_copy_end") !== null || this.maxRowid() > this.cursor) this.host.wake(Date.now());
  }

  /**
   * Whether a legacy write may happen now (§9.2): not when the freeze is recorded (`frozen`), while a root-first commit
   * is in flight or the freeze is unread in this boot and the root cannot be read (EE15, FF4), nor at the size cap,
   * where the first write to find it starts the freeze's root round trip.
   */
  private async writable(): Promise<true | LegacyMirrorAnswer> {
    const frozen = (): LegacyMirrorAnswer | null => (this.frozenAt === null ? null : { ok: true, state: "frozen", legacyFrozenAt: this.frozenAt });
    if (frozen()) return frozen()!;
    if (this.inflight) return unavailable("global:main's root-first commit is in flight; retry");
    if (!this.freezeRead && !(await this.rootFirst({}))) return frozen() ?? unavailable("global:main cannot read the legacy freeze from the directory root; retry");
    if (frozen()) return frozen()!;
    if (this.inflight) return unavailable("global:main's root-first commit is in flight; retry");
    if (this.host.databaseSize() >= (dirTest.freezeBytes ?? LEGACY_FREEZE_BYTES)) {
      this.host.background(this.rootFirst({ frozenAt: Date.now() }));
      return unavailable("global:main is recording the legacy freeze in the directory root; retry");
    }
    return true;
  }

  /** Legacy rows in one transaction; the copy cursor follows them when it was at `max(rowid)` (§9.2). */
  private write(rows: Array<{ shard: string; registeredAt: number }>, also?: () => void): number {
    ensureBroadcastTables(this.host.db);
    return this.host.db.transaction(() => {
      const atMax = this.cursor >= this.maxRowid();
      let inserted = 0;
      for (const r of rows) if (upsertLegacyRow(this.host.db, r.shard, r.registeredAt)) inserted++;
      if (atMax && inserted && legacyRank(this.phase) >= 1) this.host.setMeta("dir_copy_cursor", String(this.maxRowid()));
      also?.();
      return inserted;
    });
  }

  /** `legacyMirror` (§9.2, P7): a bucket's batch into the legacy table, or why not (an answer, never an exception). */
  async mirror(a: LegacyMirrorArgs): Promise<LegacyMirrorAnswer> {
    if (!DIR_TEST_FLAG) return unavailable("this runtime takes no legacy mirror", "protocol");
    if (negotiateDirProtocol(a?.p) === null) return unavailable(`global:main serves directory protocol ${DIR_PROTOCOL}, not ${String(a?.p)}`, "protocol");
    const rows = a.rows;
    if (!Array.isArray(rows) || rows.length > MIRROR_BATCH || rows.some((r) => typeof r?.shard !== "string" || !isValidShardName(r.shard) || !Number.isSafeInteger(r.registeredAt) || r.registeredAt < 0)) {
      return unavailable(`a legacy mirror batch is 0..${MIRROR_BATCH} rows of a valid shard name and an integer registeredAt`, "protocol");
    }
    if (legacyRank(this.phase) >= legacyRank("retired")) return { ok: true, state: "retired" };
    // In every phase (buckets exist only once the root adopted a layout): the size cap holds from the first batch.
    const w = await this.writable();
    if (w !== true) return w;
    return { ok: true, state: "applied", applied: this.write(rows) };
  }

  /**
   * `registerShard`'s legacy side (§4.2, §5): undefined is today's call (no flag, or `global` without a dual write).
   * Otherwise `register` runs the targets' half with the row written here: the dual write's time (the bucket's), or,
   * from `copying` on, a forward to the shard's bucket first (a refusal refuses the registration) and its time (V12).
   */
  async register(shard: string, dir: { registeredAt?: unknown } | undefined, targets: () => { registered: boolean; snapshot: boolean }): Promise<{ registered: boolean; snapshot: boolean } | undefined> {
    if (!DIR_TEST_FLAG || !isValidShardName(shard)) return undefined;
    let at = Number.isSafeInteger(dir?.registeredAt) && (dir!.registeredAt as number) >= 0 ? (dir!.registeredAt as number) : undefined;
    if (this.phase === "global") {
      if (at === undefined) return undefined;
    } else if (at === undefined) {
      const rec = this.record;
      const b = rec ? bucketOf(shard, rec.n) : -1;
      const r = rec ? await this.host.bucket(b).dirRegister({ b, p: DIR_PROTOCOL, n: rec.n, incarnation: rec.incarnation, shard }) : null;
      if (!r?.ok) throw new EmberError("Unavailable", `ember: global:main could not forward ${shard}'s registration to its bucket${r ? `: ${r.code} (${r.reason}) ${r.message}` : ""}; retry`, { reason: "directory" } satisfies UnavailableData);
      at = r.registeredAt;
    }
    if (this.phase !== "global" && (await this.writable()) !== true) at = undefined; // the mirror's queue holds the row (m5)
    let out = { registered: false, snapshot: false };
    this.write(at === undefined ? [] : [{ shard, registeredAt: at }], () => {
      out = targets();
    });
    return { registered: at !== undefined && out.registered, snapshot: out.snapshot };
  }

  /**
   * The alarm's copy (§9.2): one batch of ~25,600 legacy rows by rowid, grouped by bucket into `dirImport` RPCs, at
   * most 32 per invocation (the last bucket done kept in meta; groups go in bucket order); the cursor advances only
   * once every group of the batch succeeded, with invalid names quarantined in the same transaction. Then `copied`,
   * root-first; then, daily, the quarantine's re-check. A failure backs off (1 s doubling to 60 s).
   */
  async tick(): Promise<void> {
    if (!DIR_TEST_FLAG || legacyRank(this.phase) < 1) return;
    const rec = this.record;
    if (!rec) return;
    try {
      if (await this.copyBatch(rec)) return this.host.wake(Date.now());
      if (this.phase === "copying" && !(await this.rootFirst({ legacy: "copied" }))) throw new Error("the root did not ack `copied`");
      await this.recheckQuarantine(rec);
      this.backoff = 0;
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
      const shard = wtf8(r.raw instanceof Uint8Array ? r.raw : new Uint8Array(r.raw as unknown as ArrayBuffer));
      const row = { shard, registeredAt: Number(r.registered_at) };
      if (!isValidShardName(shard)) bad.push({ ...row, rowId: Number(r.id), at: Date.now() });
      else if (bucketOf(shard, rec.n) > last) {
        const b = bucketOf(shard, rec.n);
        groups.set(b, [...(groups.get(b) ?? []), row]);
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

  /** Daily (P1): an entry whose name is valid now and whose bucket holds it (it re-registered) leaves the quarantine. */
  private async recheckQuarantine(rec: DirLayoutRecord): Promise<void> {
    const due = Number(this.host.getMeta("dir_quarantine_check") ?? 0);
    if (Date.now() < due || !this.hasTable(QUARANTINE)) return;
    const gone: string[] = [];
    for (const q of this.quarantine().entries.filter((e) => isValidShardName(e.shard)).slice(0, COPY_RPCS)) {
      const b = bucketOf(q.shard, rec.n);
      const r = await this.host.bucket(b).dirGet({ b, shard: q.shard });
      if (r.ok && r.row) gone.push(q.shard);
    }
    this.host.db.transaction(() => {
      this.drop(gone, "re-registered", null);
      this.host.setMeta("dir_quarantine_check", String(Date.now() + QUARANTINE_RECHECK_MS));
    });
  }

  /** The quarantine and the drops recorded (`GET /shards/quarantine`); empty where the copy never quarantined. */
  quarantine(): { entries: QuarantineEntry[]; drops: QuarantineDrop[] } {
    if (!this.hasTable(QUARANTINE)) return { entries: [], drops: [] };
    const { db } = this.host;
    return {
      entries: db.exec(`SELECT shard, row_id, registered_at, at FROM ${QUARANTINE} ORDER BY row_id`).rows.map((r) => ({ shard: String(r.shard), rowId: Number(r.row_id), registeredAt: Number(r.registered_at), at: Number(r.at) })),
      drops: db.exec(`SELECT shard, at, reason, caller FROM ${DROPS} ORDER BY id`).rows.map((r) => ({ shard: String(r.shard), at: Number(r.at), reason: String(r.reason), caller: r.caller === null ? null : String(r.caller) })),
    };
  }

  /** Drops entries (`prune --quarantined`, P1), each recorded in `global:main` with its time, reason and caller. */
  drop(names: string[] | "all", reason: string, caller: string | null): string[] {
    if (!this.hasTable(QUARANTINE)) return [];
    const { db } = this.host;
    return db.transaction(() => {
      const want = names === "all" ? null : new Set(names);
      const now = Date.now();
      const dropped = this.quarantine().entries.map((e) => e.shard).filter((s) => !want || want.has(s));
      for (const s of dropped) {
        db.exec(`DELETE FROM ${QUARANTINE} WHERE shard = ?`, s);
        db.exec(`INSERT INTO ${DROPS} (shard, at, reason, caller) VALUES (?, ?, ?, ?)`, s, now, reason, caller);
      }
      return dropped;
    });
  }

  /** `global:main`'s half of `/shards/migration`: no write, and no read of a table that does not exist. */
  status(): LegacyStatus {
    const end = this.host.getMeta("dir_copy_end");
    const quarantined = this.hasTable(QUARANTINE) ? Number(this.host.db.exec(`SELECT COUNT(*) AS n FROM ${QUARANTINE}`).rows[0]?.n ?? 0) : 0;
    return { legacy: this.phase, legacyFrozenAt: this.frozenAt, record: this.record, copy: { cursor: this.cursor, maxRowid: this.maxRowid(), batchEnd: end === null ? null : Number(end) }, quarantined };
  }
}
