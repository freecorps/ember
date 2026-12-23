// The shards' reports to their buckets and the buckets' aggregates (#218 slice 7a′1, docs/design/catalog.md §7.1, CR1,
// CR8, DD11, DD13, EE6, EE7, EE13, EE14, EE18, FF1, FF2, V15), under the test flag (the `catalog` project): the report
// rule's exact answers (out of order, duplicated, after a fence, `unknown`), a first registration carrying the report,
// a shard adopting a refusal, a restore fencing its reports at its bucket (and proceeding unfenced, logged, when the
// bucket cannot be reached), the post-restore fence (rule 2a), `_ember_dir_schema_counts` and the `shard_buckets` blob
// agreeing with the shards, the D1 writes per hour, `fields=report`, the `_dir` metrics points, and a `global`
// environment's paths left alone. Time is driven (`dirTest.now`, a clock years ahead so no alarm fires by itself) and
// jitter fixed (`dirTest.random`); no test waits on the wall clock.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { alarmTime } from "../src/alarm-time.ts";
import { AGG_DELAY_MS, dirTest, type DirBucket, type DirBucketStats, type SentinelSink } from "../src/directory.ts";
import { REFENCE_BACKOFF_MIN_MS, REFENCE_REFUSED_MS, REPORT_RETRY_MS, REPORT_SIZE_FLOOR, ShardReports, type ReportHost } from "../src/directory-report.ts";
import { setMetricsSink } from "../src/metrics.ts";
import { DIR_ENTRY_POINTS, Shard } from "../src/shard.ts";
import { api } from "./helpers.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-reports" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };
const UNDO = "undo-bookmark-of-the-reports-test";
const HOUR = 3_600_000;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const bucket = (b: number) => byName(`_dir:${b}`);
const call = (path: string) => SELF.fetch(`http://ember${path}`, { headers: { authorization: "Bearer admin-secret" } });

type Inner = {
  getMeta(k: string): string | null;
  deleteMeta(k: string): void;
  maintenance(): Promise<void>;
  dirLayoutMemo: unknown;
  setMeta(k: string, v: string): void;
  setShardName(name: string): void;
  reports: ShardReports;
  sendDirReport(): Promise<void>;
  refence(): Promise<void>;
  dir: DirBucket;
  env: Record<string, unknown>;
};
const inner = (i: Shard) => i as unknown as Inner;
const meta = (name: string, ...ks: string[]) => runInDurableObject(byName(name), (i: Shard) => Object.fromEntries(ks.map((k) => [k, inner(i).getMeta(k)])));
const sql = (stub: DurableObjectStub, q: string, ...p: SqlStorageValue[]) => runInDurableObject(stub, (_i: Shard, s) => s.storage.sql.exec(q, ...p).toArray());
/** The row `name` has in its bucket: its report pair and fields. */
const row = async (name: string) =>
  (await sql(bucket(bucketOf(name, N)), "SELECT d.report_epoch AS epoch, d.report_seq AS seq, s.version, d.db_size AS size, d.last_write AS lastWrite FROM _ember_dir_shards d LEFT JOIN _ember_dir_schemas s ON s.id = d.schema_id WHERE d.kind || ':' || d.key = ?", name))[0] ?? null;
/** The report pair and flag a shard persisted. */
const own = (name: string) => meta(name, "dir_report_epoch", "dir_report_seq", "dir_report_due", "dir_refence");

let used = 0;
/** A fresh kind, so every test's counters start empty. */
const freshKind = (p: string) => `${p}${(used++).toString(36)}${crypto.randomUUID().slice(0, 4).replace(/[^a-z]/g, "q")}`;
/** A shard name of kind `kind` in bucket `b`. */
function nameIn(b: number, kind: string): string {
  for (;;) {
    const s = `${kind}:${crypto.randomUUID().slice(0, 12)}`;
    if (bucketOf(s, N) === b) return s;
  }
}
async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  for (let k = 0; k < 300; k++) {
    const v = await f();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never settled: ${what}`);
}
/** `name`'s first registration (the gate's, started by its name's arrival), settled with its report. */
async function registered(name: string): Promise<void> {
  await runInDurableObject(byName(name), (i: Shard) => inner(i).setShardName(name));
  await until(() => meta(name, "dir_registered", "dir_report_due"), (m) => m.dir_registered !== null && m.dir_report_due === null, `${name}'s registration`);
}
/** A report due now on `name`, sent and settled. */
const reportNow = (name: string) =>
  runInDurableObject(byName(name), async (i: Shard) => {
    inner(i).reports.markDue(clock);
    await inner(i).sendDirReport();
  });
const report = (b: number, shard: string, epoch: number, seq: number, r: { schemaVersion?: string | null; dbSize?: number; lastWrite?: number | null } = {}) =>
  bucket(b).dirReport({ ...L, b, shard, epoch, seq, report: { schemaVersion: r.schemaVersion ?? null, dbSize: r.dbSize ?? 0, lastWrite: r.lastWrite ?? null } });

/** A restore scheduled for the next session (restore.test.ts): the platform's call answers an undo bookmark. */
const fakeSchedule = (name: string) =>
  runInDurableObject(byName(name), (_i: Shard, state) => {
    (state.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => UNDO;
  });
/** What a real restore leaves: a new instance on an older database, its report counter rolled back to `seq`, no flag. */
async function simulateApplied(name: string, seq: number): Promise<void> {
  await sql(byName(name), "DELETE FROM _ember_rt_meta WHERE k IN ('restore_pending', 'dir_report_due', 'dir_report_due_from', 'dir_report_at')");
  await sql(byName(name), "UPDATE _ember_rt_meta SET v = ? WHERE k = 'dir_report_seq'", String(seq));
  await evictDurableObject(byName(name));
}
async function restore(name: string, o: { rolledBackTo: number }): Promise<void> {
  const stub = byName(name) as unknown as Shard;
  await fakeSchedule(name);
  const bookmark = (await stub.bookmarks(name))[0]!.bookmark;
  const p = await stub.restorePrepare(name, bookmark, "rep");
  await simulateApplied(name, o.rolledBackTo);
  await (byName(name) as unknown as Shard).restoreFinish(name, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark, label: "rep" });
}

let clock = Date.now() + 10 * 365 * 86_400_000;
beforeAll(async () => {
  dirTest.now = () => clock;
  dirTest.random = () => 0;
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
});
beforeEach(() => {
  clock += 10 * 60_000; // a fresh admission window
  dirTest.layout = SECRET;
});
afterEach(() => {
  delete dirTest.failFence;
  delete dirTest.failReport;
  delete dirTest.reportAnswered;
  delete dirTest.failRegister;
  delete dirTest.registerAttempts;
  delete dirTest.hangFence;
  delete dirTest.fenceAttemptMs;
  setMetricsSink(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const k of ["now", "random", "layout", "failFence", "failReport", "reportAnswered", "failRegister", "registerAttempts", "hangFence", "fenceAttemptMs"] as const) delete dirTest[k];
});

describe("the report rule at the bucket (§7.1 rule 1, CR8, EE18)", () => {
  it("applies a pair above the row's, refuses one at or below it with the row's pair, and fences raise the epoch", async () => {
    const b = 4;
    const s = nameIn(b, freshKind("ra"));
    // No row: `unknown` (the shard registers again with the report, V15).
    expect(await report(b, s, 0, 1)).toEqual({ ok: true, unknown: true });
    expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    // A row without a report reads (0, 0) (EE18): (0, 0) is not above it, (0, 1) is.
    expect(await report(b, s, 0, 0)).toEqual({ ok: true, applied: false, epoch: 0, seq: 0 });
    expect(await report(b, s, 0, 1, { schemaVersion: "v1", dbSize: 10 })).toEqual({ ok: true, applied: true, epoch: 0, seq: 1 });
    // Duplicated: refused with the row's pair, nothing written.
    expect(await report(b, s, 0, 1, { schemaVersion: "v2", dbSize: 99 })).toEqual({ ok: true, applied: false, epoch: 0, seq: 1 });
    expect(await report(b, s, 0, 3, { schemaVersion: "v1", dbSize: 30 })).toEqual({ ok: true, applied: true, epoch: 0, seq: 3 });
    // Out of order: (0, 2) after (0, 3).
    expect(await report(b, s, 0, 2, { schemaVersion: "v2", dbSize: 20 })).toEqual({ ok: true, applied: false, epoch: 0, seq: 3 });
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 3, version: "v1", size: 30 });
    // The fence: (1, 0), so every report produced before it is refused, whatever its seq.
    expect(await bucket(b).dirReportFence({ ...L, b, shard: s })).toEqual({ ok: true, epoch: 1, seq: 0 });
    expect(await report(b, s, 0, 9, { dbSize: 90 })).toEqual({ ok: true, applied: false, epoch: 1, seq: 0 });
    expect(await report(b, s, 1, 1, { dbSize: 11, lastWrite: 5 })).toEqual({ ok: true, applied: true, epoch: 1, seq: 1 });
    // A report without a schema keeps the row's; one without a last write keeps it too.
    expect(await report(b, s, 1, 2, { dbSize: 12 })).toMatchObject({ applied: true });
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 2, version: "v1", size: 12, lastWrite: 5 });
    // A fence on a shard the bucket lacks registers it (its group occupied), at (1, 0).
    const t = nameIn(b, freshKind("rb"));
    expect(await bucket(b).dirReportFence({ ...L, b, shard: t })).toEqual({ ok: true, epoch: 1, seq: 0 });
    expect(await row(t)).toMatchObject({ epoch: 1, seq: 0, version: null, size: null });
    // A malformed report is refused before anything is read.
    expect(await bucket(b).dirReport({ ...L, b, shard: s, epoch: 2, seq: -1, report: { schemaVersion: null, dbSize: 0, lastWrite: null } })).toMatchObject({ ok: false, code: "DirectoryMismatch" });
    expect(await bucket(b).dirRegister({ ...L, b, shard: t, report: { epoch: 2, seq: 1, schemaVersion: "", dbSize: 0, lastWrite: null } })).toMatchObject({ ok: false, code: "DirectoryMismatch" });
  });

  it("a registration carries a report (V15): applied by the same rule, its answer in the registration's", async () => {
    const b = 5;
    const s = nameIn(b, freshKind("rc"));
    const r = { schemaVersion: "v1", dbSize: 7, lastWrite: 3 };
    expect(await bucket(b).dirRegister({ ...L, b, shard: s, report: { epoch: 0, seq: 4, ...r } })).toMatchObject({ ok: true, report: { applied: true, epoch: 0, seq: 4 } });
    expect(await bucket(b).dirRegister({ ...L, b, shard: s, report: { epoch: 0, seq: 4, ...r } })).toMatchObject({ ok: true, report: { applied: false, epoch: 0, seq: 4 } });
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 4, version: "v1", size: 7, lastWrite: 3 });
  });
});

describe("a shard's reports (§7.1 rules 1, 3 and 4)", () => {
  it("the first registration carries the report; a refusal above the shard's pair is adopted and sent again; `unknown` registers again", async () => {
    const s = nameIn(6, freshKind("rd"));
    await registered(s);
    const version = (await meta(s, "schema_version")).schema_version;
    expect(version).not.toBeNull();
    // Rule 1: seq 1, persisted, on the registration; applied, so the flag is clear.
    expect(await own(s)).toEqual({ dir_report_epoch: null, dir_report_seq: "1", dir_report_due: null, dir_refence: null });
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 1, version, size: expect.any(Number) });
    await reportNow(s);
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 2 });
    // Another fence (a restore elsewhere in the shard's history): the next report is refused with (1, 0), adopted
    // (above the shard's (0, 2)), and sent again at once as (1, 1).
    const b = bucketOf(s, N);
    expect(await bucket(b).dirReportFence({ ...L, b, shard: s })).toMatchObject({ ok: true, epoch: 1 });
    await reportNow(s);
    expect(await own(s)).toMatchObject({ dir_report_epoch: "1", dir_report_seq: "1", dir_report_due: null });
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 1 });
    // The row is gone (a lost bucket's rebuild): `unknown`, and the shard registers again with the report attached.
    await sql(bucket(b), "DELETE FROM _ember_dir_shards WHERE kind || ':' || key = ?", s);
    await reportNow(s);
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 3, version });
    expect((await own(s)).dir_report_due).toBeNull();
  });

  it("`unknown`, then the registration's report refused above the shard's pair: adopted and re-sent in the same turn (Mira on #382)", async () => {
    const s = nameIn(14, freshKind("rl"));
    await registered(s);
    const b = bucketOf(s, N);
    // The row is lost; between the report's `unknown` and the shard's registration, a fence re-inserts it at (1, 0).
    await sql(bucket(b), "DELETE FROM _ember_dir_shards WHERE kind || ':' || key = ?", s);
    dirTest.reportAnswered = async (shard) => {
      delete dirTest.reportAnswered;
      expect(await bucket(b).dirReportFence({ ...L, b, shard })).toMatchObject({ ok: true, epoch: 1 });
    };
    await reportNow(s);
    // When the turn's promise settles: (0, 2) unknown, the registration's (0, 3) refused with (1, 0), adopted, (1, 1) applied.
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 1 });
    expect(await own(s)).toMatchObject({ dir_report_epoch: "1", dir_report_seq: "1", dir_report_due: null });
  });

  it("a failed send spends its pair, keeps the flag and arms the alarm; the retry sends the next pair (Mira on #382)", async () => {
    const s = nameIn(15, freshKind("rm"));
    await registered(s);
    vi.spyOn(console, "error").mockImplementation(() => {});
    dirTest.failReport = 1;
    await reportNow(s);
    const m = await meta(s, "dir_report_seq", "dir_report_due", "dir_report_at");
    expect(m).toEqual({ dir_report_seq: "2", dir_report_due: "1", dir_report_at: String(clock + 5 * 60_000) });
    expect(await runInDurableObject(byName(s), (_i: Shard, st) => st.storage.getAlarm())).toBeLessThanOrEqual(clock + 5 * 60_000);
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 1 });
    clock += 5 * 60_000;
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 3 });
    expect((await own(s)).dir_report_due).toBeNull();
  });

  it("`unknown` whose re-registration fails: one registration, the report paced by its backoff, one per window (review A M1)", async () => {
    const s = nameIn(19, freshKind("rr"));
    await registered(s);
    const b = bucketOf(s, N);
    await sql(bucket(b), "DELETE FROM _ember_dir_shards WHERE kind || ':' || key = ?", s);
    vi.spyOn(console, "error").mockImplementation(() => {});
    dirTest.failRegister = 1_000;
    dirTest.registerAttempts = 0;
    await reportNow(s);
    expect(dirTest.registerAttempts).toBe(1);
    // The report waits for the failed registration's `dir_rereg_at` (its backoff), which will carry it.
    const m = await meta(s, "dir_report_at", "dir_rereg_at", "dir_report_due");
    expect(Number(m.dir_report_at)).toBeGreaterThan(clock);
    expect(m).toMatchObject({ dir_report_at: m.dir_rereg_at, dir_report_due: "1" });
    // The alarm at the same instant: nothing.
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    expect(dirTest.registerAttempts).toBe(1);
    // Each window: one registration (the re-registration's), whichever path fires first, and the report waits again.
    for (let w = 2; w <= 4; w++) {
      clock = Number((await meta(s, "dir_rereg_at")).dir_rereg_at);
      await runInDurableObject(byName(s), (i: Shard) => i.alarm());
      expect(dirTest.registerAttempts).toBe(w);
      const n = await meta(s, "dir_report_at", "dir_rereg_at");
      expect(Number(n.dir_rereg_at)).toBeGreaterThan(clock);
      expect(Number(n.dir_report_at)).toBeGreaterThan(clock);
    }
    // The bucket back: the next window's registration carries the report, applied.
    delete dirTest.failRegister;
    clock = Number((await meta(s, "dir_rereg_at")).dir_rereg_at);
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    await until(() => own(s), (x) => x.dir_report_due === null, "the carried report");
    expect(await row(s)).toMatchObject({ epoch: 0, seq: Number((await own(s)).dir_report_seq) });
  });

  it("a refusal answered during a reservation is not adopted (EE14, review A's seed): exact outcomes", async () => {
    const s = nameIn(18, freshKind("rq"));
    await registered(s);
    const b = bucketOf(s, N);
    // The row fenced to (1, 0): the shard's next report, (0, 2), is refused with it.
    expect(await bucket(b).dirReportFence({ ...L, b, shard: s })).toMatchObject({ ok: true, epoch: 1, seq: 0 });
    await fakeSchedule(s);
    const bookmark = (await (byName(s) as unknown as Shard).bookmarks(s))[0]!.bookmark;
    const out = await runInDurableObject(byName(s), async (i: Shard) => {
      // The answer arrives once a restorePrepare reserved (and fenced again, to (2, 0), and scheduled).
      dirTest.reportAnswered = async () => {
        delete dirTest.reportAnswered;
        await i.restorePrepare(s, bookmark, "during");
      };
      inner(i).reports.markDue(clock);
      await inner(i).sendDirReport();
      return Object.fromEntries(["dir_report_epoch", "dir_report_seq", "dir_report_due", "dir_report_due_from"].map((k) => [k, inner(i).getMeta(k)]));
    });
    // Not adopted: the pair and the flag as the send left them.
    expect(out).toEqual({ dir_report_epoch: null, dir_report_seq: "2", dir_report_due: "1", dir_report_due_from: "0:1" });
    expect(await row(s)).toMatchObject({ epoch: 2, seq: 0 });
  });

  it("FF1, EE6, EE7: only an applied answer above `due_from` clears the flag; a refusal at or below the shard's pair is not adopted", () => {
    const m = new Map<string, string>();
    let reserved = false;
    const host: ReportHost = { getMeta: (k) => m.get(k) ?? null, setMeta: (k, v) => void m.set(k, v), deleteMeta: (k) => void m.delete(k), transaction: (fn) => fn(), reserved: () => reserved };
    const r = new ShardReports(host);
    r.markDue(0);
    expect(r.take()).toEqual({ epoch: 0, seq: 1 });
    // A second event sets the flag again while (0, 1) is in flight: due_from = (0, 1).
    r.markDue(0);
    expect(r.answer({ applied: true, epoch: 0, seq: 1 }, 0, 1)).toBe("kept");
    expect(r.dueAt()).toBe(0);
    // A refusal at the shard's own pair: not adopted (EE7), the flag stays (EE6).
    expect(r.answer({ applied: false, epoch: 0, seq: 1 }, 0, 1)).toBe("kept");
    expect(r.take()).toEqual({ epoch: 0, seq: 2 });
    expect(r.answer({ applied: true, epoch: 0, seq: 2 }, 0, 1)).toBe("cleared");
    expect(r.dueAt()).toBeNull();
    // Reserved (rule 2, EE14): nothing taken, nothing adopted, the post-restore fence's debt kept (II2).
    r.markDue(0);
    r.owe("n1");
    reserved = true;
    expect(r.take()).toBeNull();
    expect(r.answer({ applied: false, epoch: 5, seq: 0 }, 0, 1)).toBe("kept");
    // `unknown` while reserved registers nothing again (Mira on #382): the flag stays for after the reservation.
    expect(r.answer({ unknown: true }, 0, 1)).toBe("kept");
    expect(r.fenced({ epoch: 5, seq: 0 }, 0)).toBe(false);
    expect([r.pair(), r.refenceAt()]).toEqual([{ epoch: 0, seq: 2 }, 0]);
    reserved = false;
    expect(r.fenced({ epoch: 5, seq: 0 }, 0)).toBe(true);
    expect([r.pair(), r.refenceAt(), r.dueFrom()]).toEqual([{ epoch: 5, seq: 0 }, null, { epoch: 5, seq: 0 }]);
    expect(r.answer({ unknown: true }, 0, 1)).toBe("register");
  });

  it("the size tick writes its day mark in the flag's transaction (Mira on #382)", () => {
    const m = new Map<string, string>();
    let tx = 0;
    const outside: string[] = [];
    const host: ReportHost = {
      getMeta: (k) => m.get(k) ?? null,
      setMeta: (k, v) => void (tx ? m.set(k, v) : (outside.push(k), m.set(k, v))),
      deleteMeta: (k) => void m.delete(k),
      transaction: (fn) => {
        tx++;
        try {
          fn();
        } finally {
          tx--;
        }
      },
      reserved: () => false,
    };
    const r = new ShardReports(host);
    expect(r.sizeTick(4 << 20, 1_000)).toBe(true);
    expect(outside).toEqual([]);
    expect([m.get("dir_report_due"), m.get("dir_report_size_at")]).toEqual(["1", "1000"]);
    // Once a day.
    expect(r.sizeTick(64 << 20, 2_000)).toBe(false);
  });

  it("the size tick's guards (review A m6): ≥ 2×, ≤ ¼, the 1 MiB floor, once a day", () => {
    const m = new Map<string, string>();
    const host: ReportHost = { getMeta: (k) => m.get(k) ?? null, setMeta: (k, v) => void m.set(k, v), deleteMeta: (k) => void m.delete(k), transaction: (fn) => fn(), reserved: () => false };
    const r = new ShardReports(host);
    const DAY = 86_400_000;
    let t = 0;
    const tick = (size: number, last: number) => {
      m.clear();
      m.set("dir_report_size", String(last));
      m.set("dir_report_size_at", String(t));
      t += DAY;
      return r.sizeTick(size, t);
    };
    const M = 8 * REPORT_SIZE_FLOOR;
    expect([tick(2 * M - 1, M), tick(2 * M, M), tick(M / 4 + 1, M), tick(M / 4, M)]).toEqual([false, true, false, true]);
    // The floor: below 1 MiB, sizes compare as 1 MiB (a 10 KiB shard growing to 1 MiB reports nothing; to 2 MiB, once).
    expect([tick(REPORT_SIZE_FLOOR, 10_240), tick(2 * REPORT_SIZE_FLOOR, 10_240), tick(1, REPORT_SIZE_FLOOR)]).toEqual([false, true, false]);
    // Once a day: a day minus 1 ms after the last mark, nothing; at the day, the flag.
    m.clear();
    m.set("dir_report_size", String(M));
    m.set("dir_report_size_at", "0");
    expect(r.sizeTick(4 * M, DAY - 1)).toBe(false);
    expect(r.sizeTick(4 * M, DAY)).toBe(true);
    expect(m.get("dir_report_due_from")).toBeDefined();
  });

  it("an active shard's hourly tick reports a quartered size once a day (review A m6)", async () => {
    const s = nameIn(26, freshKind("rt"));
    await registered(s);
    const seq = Number((await own(s)).dir_report_seq);
    const tick = () =>
      runInDurableObject(byName(s), async (i: Shard) => {
        inner(i).setMeta("maint_version", "not-this-one"); // active: something committed since the last tick
        await inner(i).maintenance();
      });
    // The last applied size 64 MiB; the shard is far smaller now: ≤ ¼, a report.
    await runInDurableObject(byName(s), (i: Shard) => inner(i).setMeta("dir_report_size", String(64 << 20)));
    await tick();
    expect(await meta(s, "dir_report_size_at", "dir_report_due")).toEqual({ dir_report_size_at: String(clock), dir_report_due: null });
    expect(await row(s)).toMatchObject({ seq: seq + 1 });
    // The next tick the same day: nothing, even with the size far off again.
    await runInDurableObject(byName(s), (i: Shard) => inner(i).setMeta("dir_report_size", String(64 << 20)));
    clock += HOUR;
    await tick();
    expect(await row(s)).toMatchObject({ seq: seq + 1 });
    expect((await own(s)).dir_report_due).toBeNull();
  });
});

describe("restores fence the reports (§7.1 rules 2 and 2a, DD13, EE13, FF2)", () => {
  it("restorePrepare fences at the bucket first; restoreFinish's fence is adopted and a report follows", async () => {
    const s = nameIn(7, freshKind("re"));
    await registered(s);
    await reportNow(s);
    await reportNow(s);
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 3 });
    const stub = byName(s) as unknown as Shard;
    await fakeSchedule(s);
    const bookmark = (await stub.bookmarks(s))[0]!.bookmark;
    const p = await stub.restorePrepare(s, bookmark, "rep");
    // Rule 2: fenced before the restore was scheduled.
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 0 });
    // Rule 2: while reserved, nothing is sent.
    await reportNow(s);
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 0 });
    // The restored database's counter is older (seq 1); its debt is persisted with `applied` and paid at once.
    await simulateApplied(s, 1);
    await (byName(s) as unknown as Shard).restoreFinish(s, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark, label: "rep" });
    await until(() => own(s), (m) => m.dir_refence === null && m.dir_report_due === null, "the post-restore fence");
    expect(await row(s)).toMatchObject({ epoch: 2, seq: 1 });
    expect(await own(s)).toMatchObject({ dir_report_epoch: "2", dir_report_seq: "1" });
  });

  it("an unreachable bucket: the restore proceeds unfenced (logged), and the post-restore fence retries with the gate's backoff", async () => {
    const s = nameIn(8, freshKind("rf"));
    await registered(s);
    await reportNow(s);
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 2 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Three attempts fail before the restore; the fourth call (the post-restore fence's first) too.
    dirTest.failFence = 4;
    await restore(s, { rolledBackTo: 1 });
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("reports not fenced; repair pending after restoreFinish"))).toHaveLength(1);
    expect(dirTest.failFence).toBe(0);
    // The row was never fenced; the shard owes the fence, retried at +1 s (the gate's first step, no jitter here).
    expect(await row(s)).toMatchObject({ epoch: 0, seq: 2 });
    const m = await until(() => meta(s, "dir_refence", "dir_refence_until", "dir_refence_backoff"), (x) => x.dir_refence_until !== null, "the failed fence");
    expect(m).toMatchObject({ dir_refence: expect.any(String), dir_refence_backoff: String(REFENCE_BACKOFF_MIN_MS), dir_refence_until: String(clock + REFENCE_BACKOFF_MIN_MS) });
    // Not before its time: the alarm leaves it owed.
    await runDurableObjectAlarm(byName(s));
    expect((await own(s)).dir_refence).not.toBeNull();
    clock += REFENCE_BACKOFF_MIN_MS;
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    await until(() => own(s), (x) => x.dir_refence === null && x.dir_report_due === null, "the retried fence");
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 1 });
  });
});

describe("the pre-restore fence's layout (Mira on #382)", () => {
  it("a layout read that throws: the restore proceeds unfenced and logged, never fenced at another layout", async () => {
    const s = nameIn(17, freshKind("ro"));
    await registered(s);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    dirTest.failFence = 1;
    await fakeSchedule(s);
    const stub = byName(s) as unknown as Shard;
    const bookmark = (await stub.bookmarks(s))[0]!.bookmark;
    const p = await runInDurableObject(byName(s), async (i: Shard) => {
      const self = i as unknown as { bucketLayout(): unknown };
      const real = self.bucketLayout.bind(i);
      let once = true;
      self.bucketLayout = () => {
        if (once) {
          once = false;
          throw new Error("test: a malformed persisted layout");
        }
        return real();
      };
      try {
        return await i.restorePrepare(s, bookmark, "rp");
      } finally {
        delete (self as { bucketLayout?: unknown }).bucketLayout;
      }
    });
    expect(p.nonce).toEqual(expect.any(String));
    // No fence call (the injected failure is still armed), the row unfenced, one log naming the cause.
    expect(dirTest.failFence).toBe(1);
    expect(await row(s)).toMatchObject({ epoch: 0 });
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("reports not fenced") && m.includes("a malformed persisted layout"))).toHaveLength(1);
  });
});

describe("the fence's bounds (review A m1, m5)", () => {
  it("a hung bucket: each pre-restore attempt has a deadline, so the restore proceeds unfenced and logged in bounded time", async () => {
    const s = nameIn(24, freshKind("ru"));
    await registered(s);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    dirTest.hangFence = 3;
    dirTest.fenceAttemptMs = 20;
    await restore(s, { rolledBackTo: 1 });
    expect(dirTest.hangFence).toBe(0);
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("reports not fenced") && m.includes("did not answer within 20 ms"))).toHaveLength(1);
    // The post-restore fence (not hung) repairs it.
    await until(() => own(s), (x) => x.dir_refence === null && x.dir_report_due === null, "the post-restore fence");
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 1 });
  });

  it("a post-restore fence refused for good (DirectoryMismatch) keeps its debt, retried hourly, not every minute", async () => {
    const s = nameIn(25, freshKind("rv"));
    await registered(s);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setLayout = (incarnation: string) =>
      runInDurableObject(byName(s), (i: Shard) => {
        inner(i).setMeta("dir_layout", JSON.stringify({ layout: "buckets", n: N, incarnation }));
        inner(i).dirLayoutMemo = undefined;
      });
    await setLayout("inc-another");
    await runInDurableObject(byName(s), async (i: Shard) => {
      inner(i).reports.owe("a-restore");
      await inner(i).refence();
    });
    expect(await meta(s, "dir_refence", "dir_refence_backoff", "dir_refence_until")).toEqual({ dir_refence: "a-restore", dir_refence_backoff: String(REFENCE_REFUSED_MS), dir_refence_until: String(clock + REFENCE_REFUSED_MS) });
    // Repaired (here: the layout back), the hour's retry lands.
    await setLayout(REC.incarnation);
    clock += REFENCE_REFUSED_MS;
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    expect(await own(s)).toMatchObject({ dir_refence: null, dir_report_due: null });
    expect(await row(s)).toMatchObject({ epoch: 1, seq: 1 });
  });
});

describe("II2: the post-restore fence's answer during a later reservation", () => {
  it("changes nothing; the debt stays and the alarm pays it once a failed restorePrepare ends its reservation", async () => {
    const s = nameIn(13, freshKind("rk"));
    await registered(s);
    const b = bucketOf(s, N);
    const out = await runInDurableObject(byName(s), async (i: Shard, state) => {
      const bookmark = (await i.bookmarks(s))[0]!.bookmark;
      (state.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => {
        throw new Error("test: the platform refused the restore");
      };
      inner(i).reports.owe("an-earlier-restore");
      // The post-restore fence goes out; a second restorePrepare reserves in the same turn, before its answer, then fails.
      const fence = inner(i).refence();
      const prepare = i.restorePrepare(s, bookmark, "fails").then(() => "scheduled", (e: unknown) => String(e));
      await fence;
      const during = inner(i).getMeta("dir_refence");
      const outcome = await prepare;
      // restorePrepare's `finally` re-armed for the debt (review A n2): due now, not at a later maintenance tick.
      return { during, outcome, after: inner(i).getMeta("dir_refence"), epoch: inner(i).getMeta("dir_report_epoch"), alarmDue: ((await state.storage.getAlarm()) ?? Infinity) <= alarmTime(Date.now()) };
    });
    // Both fences committed at the bucket (1, then the failed prepare's 2); the shard adopted neither.
    expect(out).toMatchObject({ during: "an-earlier-restore", outcome: expect.stringContaining("the platform refused the restore"), after: "an-earlier-restore", epoch: null, alarmDue: true });
    expect(await row(s)).toMatchObject({ epoch: 2, seq: 0 });
    // The alarm (the reservation over) pays the debt: a third fence, adopted, and the report under it.
    // The alarm awaits the fence and the report its adoption owes (Mira on #382): both done when it returns.
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    expect(await own(s)).toMatchObject({ dir_refence: null, dir_report_due: null });
    expect(await row(s)).toMatchObject({ epoch: 3, seq: 1 });
    expect(b).toBe(13);
  });
});

describe("the counters and their D1 path (§7.1, CR1, DD11)", () => {
  it("a row's first report counts its size once (Mira on #382): inserted at 0 bytes, its first report adds its size", async () => {
    const b = 16;
    const kind = freshKind("rn");
    const [x, y] = [nameIn(b, kind), nameIn(b, kind)];
    const bytes = async () => (await runInDurableObject(bucket(b), (i: Shard) => inner(i).dir.stats())).kinds[kind]!.bytes;
    for (const s of [x, y]) expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    expect(await bytes()).toBe(0);
    expect(await report(b, x, 0, 1, { dbSize: 700 })).toMatchObject({ applied: true });
    expect(await bytes()).toBe(700);
    expect(await report(b, y, 0, 1, { dbSize: 50 })).toMatchObject({ applied: true });
    expect(await report(b, x, 0, 2, { dbSize: 600 })).toMatchObject({ applied: true });
    expect(await bytes()).toBe(650);
    // A registration carrying its first report (V15): the same.
    const z = nameIn(b, kind);
    expect(await bucket(b).dirRegister({ ...L, b, shard: z, report: { epoch: 0, seq: 1, schemaVersion: null, dbSize: 25, lastWrite: null } })).toMatchObject({ ok: true });
    expect(await bytes()).toBe(675);
  });

  it("`_ember_dir_schema_counts` and the `shard_buckets` blob agree with the shards; ≤ 1 D1 write per bucket per hour", async () => {
    const b = 9;
    const kind = freshKind("rg");
    // Three real shards (their registrations carry their reports) and two by RPC on other schemas.
    const real = [nameIn(b, kind), nameIn(b, kind), nameIn(b, kind)];
    for (const s of real) await registered(s);
    const version = (await meta(real[0]!, "schema_version")).schema_version!;
    const [x, y] = [nameIn(b, kind), nameIn(b, kind)];
    for (const s of [x, y]) expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    expect(await report(b, x, 0, 1, { schemaVersion: "old", dbSize: 100 })).toMatchObject({ applied: true });
    expect(await report(b, y, 0, 1, { schemaVersion: "old", dbSize: 200 })).toMatchObject({ applied: true });
    // y migrates: "old" 2 → 1, and x too: the row of "old" is deleted at 0 (DD11).
    expect(await report(b, y, 0, 2, { schemaVersion: version, dbSize: 250 })).toMatchObject({ applied: true });
    const counts = () => sql(bucket(b), "SELECT s.version, c.n FROM _ember_dir_schema_counts c JOIN _ember_dir_schemas s ON s.id = c.schema_id WHERE c.kind = ? ORDER BY s.version", kind);
    expect(await counts()).toEqual([{ version, n: 4 }, { version: "old", n: 1 }].sort((p, q) => (p.version < q.version ? -1 : 1)));
    expect(await report(b, x, 0, 2, { schemaVersion: version, dbSize: 150 })).toMatchObject({ applied: true });
    expect(await counts()).toEqual([{ version, n: 5 }]);
    // The counts are the shards' own: each row's schema is its shard's `schema_version`.
    const sizes = await Promise.all(real.map(async (s) => Number((await row(s))!.size)));
    const stats = (await runInDurableObject(bucket(b), (i: Shard) => inner(i).dir.stats())) as DirBucketStats;
    expect(stats.kinds[kind]).toMatchObject({ shards: 5, bytes: sizes.reduce((p, q) => p + q, 0) + 150 + 250 });
    expect(stats.schemas[kind]).toEqual({ [version]: 5 });

    // The D1 path: one upsert once the hour passed, none before, none while nothing changes. Writes are counted at
    // the binding the bucket calls (a wrapper, so the real D1 still runs them).
    const writes: string[] = [];
    await runInDurableObject(bucket(b), (i: Shard) => {
      const e = inner(i).env;
      const real = e.EMBER_REGISTRY as D1Database;
      e.EMBER_REGISTRY = {
        prepare: (q: string) => {
          const st = real.prepare(q);
          if (!q.startsWith("INSERT INTO shard_buckets")) return st;
          return { bind: (...v: unknown[]) => ({ run: async () => { const out = await st.bind(...v).run(); writes.push(q); return out; } }) };
        },
      };
    });
    await env.EMBER_REGISTRY.prepare("DROP TABLE IF EXISTS shard_buckets").run();
    const due = Number((await sql(bucket(b), "SELECT v FROM _ember_rt_meta WHERE k = 'agg_due'"))[0]!.v);
    expect(due).toBeLessThanOrEqual(clock + AGG_DELAY_MS);
    const stored = async () => (await env.EMBER_REGISTRY.prepare("SELECT stats FROM shard_buckets WHERE incarnation = ? AND bucket = ?").bind(REC.incarnation, b).all<{ stats: string }>()).results;
    // Three hours of reports, one every minute (each changes the bytes): the bucket writes once per hour at most.
    let seq = 2;
    for (let minute = 0; minute < 180; minute++) {
      clock += 60_000;
      expect(await report(b, x, 0, ++seq, { dbSize: 150 + seq })).toMatchObject({ applied: true });
      await runDurableObjectAlarm(bucket(b));
    }
    // 180 changes in 3 h: an upsert an hour after the first change (minute 60, creating the dropped table first, §7.4)
    // and an hour after the next change (minute 121); the changes since are owed to minute 182.
    expect(writes).toHaveLength(2);
    const blob = JSON.parse((await stored())[0]!.stats) as DirBucketStats;
    expect(blob.schemas[kind]).toEqual({ [version]: 5 });
    expect(blob.kinds[kind]!.shards).toBe(5);
    // The window's last changes are written by the alarm they armed, within the hour.
    clock += HOUR;
    expect(await runDurableObjectAlarm(bucket(b))).toBe(true);
    expect(writes).toHaveLength(3);
    expect(JSON.parse((await stored())[0]!.stats)).toEqual(await runInDurableObject(bucket(b), (i: Shard) => inner(i).dir.stats()));
    // Nothing changes for two hours: no alarm owed, no write.
    clock += 2 * HOUR;
    expect(await runDurableObjectAlarm(bucket(b))).toBe(false);
    expect(writes).toHaveLength(3);
  });
});

describe("the aggregates' duty is kept until its write succeeds (review A M2, m3)", () => {
  const aggMeta = (b: number) => sql(bucket(b), "SELECT k, v FROM _ember_rt_meta WHERE k IN ('agg_due', 'agg_dirty') ORDER BY k");
  const hang: SentinelSink = { db: { prepare: () => ({ bind: () => ({ run: () => new Promise<unknown>(() => {}) }) }) } as unknown as SentinelSink["db"], project: "p", env: "e" };

  it("owed with no alarm (a reset between its commit and setAlarm): the bucket's boot re-arms it", async () => {
    const b = 20;
    const s = nameIn(b, freshKind("ra"));
    expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    await runInDurableObject(bucket(b), (_i: Shard, st) => st.storage.deleteAlarm());
    expect(await report(b, s, 0, 1, { dbSize: 5 })).toMatchObject({ applied: true });
    await evictDurableObject(bucket(b));
    expect(await report(b, s, 0, 2, { dbSize: 6 })).toMatchObject({ applied: true });
    const due = Number((await aggMeta(b)).find((r) => r.k === "agg_due")!.v);
    expect(await runInDurableObject(bucket(b), (_i: Shard, st) => st.storage.getAlarm())).toBe(due);
  });

  it("a reset during the D1 write leaves it owed at the retry time", async () => {
    const b = 21;
    const s = nameIn(b, freshKind("rb"));
    expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    const now = clock + AGG_DELAY_MS + 1;
    await runInDurableObject(bucket(b), async (i: Shard, st) => {
      void inner(i).dir.flushAggregates(hang, now);
      await st.storage.deleteAlarm(); // the write's own alarm turn: nothing else armed
    });
    await evictDurableObject(bucket(b));
    expect(await aggMeta(b)).toEqual([{ k: "agg_due", v: String(now + 5 * 60_000) }]);
    // Its boot arms it.
    await bucket(b).dirSum(b);
    expect(await runInDurableObject(bucket(b), (_i: Shard, st) => st.storage.getAlarm())).toBe(now + 5 * 60_000);
  });

  it("a change during the write is not lost: owed an hour after the write; a late write never overwrites a newer blob", async () => {
    const b = 22;
    const s = nameIn(b, freshKind("rc"));
    expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    const db = env.EMBER_REGISTRY;
    const sent: Array<{ q: string; v: unknown[] }> = [];
    let release: (() => void) | null = null;
    const sink = (gated: boolean): SentinelSink => ({
      db: {
        prepare: (q: string) => ({
          bind: (...v: unknown[]) => ({
            run: async () => {
              if (q.startsWith("INSERT INTO shard_buckets")) sent.push({ q, v });
              if (gated) await new Promise<void>((r) => (release = r));
              return db.prepare(q).bind(...v).run();
            },
          }),
        }),
      } as unknown as SentinelSink["db"],
      project: "p",
      env: "e",
    });
    await db.prepare("CREATE TABLE IF NOT EXISTS shard_buckets (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, bucket INTEGER NOT NULL, stats TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, bucket))").run();
    const next = await runInDurableObject(bucket(b), async (i: Shard) => {
      const flush = inner(i).dir.flushAggregates(sink(true), clock + AGG_DELAY_MS);
      // The change, while the write is in flight.
      expect(await i.dirReport({ ...L, b, shard: s, epoch: 0, seq: 1, report: { schemaVersion: null, dbSize: 77, lastWrite: null } })).toMatchObject({ applied: true });
      while (!release) await new Promise((r) => setTimeout(r, 1));
      (release as () => void)();
      return flush;
    });
    expect(next).toBe(clock + AGG_DELAY_MS);
    // Still dirty (the change is in no written snapshot yet), owed an hour after the write.
    expect(await aggMeta(b)).toEqual([
      { k: "agg_dirty", v: "1" },
      { k: "agg_due", v: String(clock + AGG_DELAY_MS) },
    ]);
    const stored = async () => JSON.parse((await db.prepare("SELECT stats FROM shard_buckets WHERE project = 'p' AND incarnation = ? AND bucket = ?").bind(REC.incarnation, b).first<{ stats: string }>())!.stats) as DirBucketStats;
    expect(await stored()).toMatchObject({ seq: 1, bytes: 0 });
    // The next write carries the change.
    expect(await runInDurableObject(bucket(b), (i: Shard) => inner(i).dir.flushAggregates(sink(false), clock + AGG_DELAY_MS))).toBeNull();
    expect(await stored()).toMatchObject({ seq: 2, bytes: 77 });
    // The first write landing again late (a lost answer, a retry): the newer blob stays (m3).
    await db.prepare(sent[0]!.q).bind(...sent[0]!.v).run();
    expect(await stored()).toMatchObject({ seq: 2, bytes: 77 });
  });
});

describe("readers (§6.2) and metrics (§15 row 49)", () => {
  it("`fields=report` adds each row's last report; another `fields` is refused", async () => {
    const kind = freshKind("rh");
    const s = nameIn(10, kind);
    await registered(s);
    const t = nameIn(11, kind);
    expect(await bucket(11).dirRegister({ ...L, b: 11, shard: t })).toMatchObject({ ok: true });
    const res = await call(`/api/_ember/shards?kinds=all&fields=report&limit=2&cursor=${encodeURIComponent(`${kind}:`)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { shards: Array<Record<string, unknown>> };
    const version = (await meta(s, "schema_version")).schema_version;
    expect(body.shards.find((r) => r.shard === s)).toMatchObject({ schemaVersion: version, dbSize: expect.any(Number), reportedAt: clock });
    expect(body.shards.find((r) => r.shard === t)).toMatchObject({ schemaVersion: null, dbSize: null, lastWrite: null, reportedAt: null });
    // Without `fields`, today's rows.
    const plain = (await (await call(`/api/_ember/shards?kinds=all&limit=2&cursor=${encodeURIComponent(`${kind}:`)}`)).json()) as { shards: Array<Record<string, unknown>> };
    expect(plain.shards.find((r) => r.shard === s)).not.toHaveProperty("schemaVersion");
    expect((await call("/api/_ember/shards?kinds=all&fields=size")).status).toBe(400);
  });

  it("each directory call writes one point tagged `_dir`, kind `directory`; a refusal is an error with its code", async () => {
    const points: Array<{ blobs?: (string | null)[] }> = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    // A second wrapping records nothing twice (Mira on #382).
    Shard.recordDirectoryEntryPoints(DIR_ENTRY_POINTS);
    const b = 12;
    const s = nameIn(b, freshKind("ri"));
    expect(await bucket(b).dirRegister({ ...L, b, shard: s })).toMatchObject({ ok: true });
    expect(await report(b, s, 0, 0)).toMatchObject({ applied: false });
    expect(await bucket(b).dirReport({ ...L, b, incarnation: "another", shard: s, epoch: 0, seq: 1, report: { schemaVersion: null, dbSize: 0, lastWrite: null } })).toMatchObject({ ok: false });
    expect(points.filter((p) => p.blobs?.[2] === "_dir").every((p) => p.blobs![4] === "directory")).toBe(true);
    const dir = points.filter((p) => p.blobs?.[7] === `_dir:${b}`).map((p) => p.blobs!.slice(2, 8));
    expect(dir).toEqual([
      ["_dir", "_dir.dirRegister", "directory", "ok", "", `_dir:${b}`],
      ["_dir", "_dir.dirReport", "directory", "ok", "", `_dir:${b}`],
      ["_dir", "_dir.dirReport", "directory", "error", "DirectoryMismatch", `_dir:${b}`],
    ]);
    // An alarm that throws is an error point too (review A n3).
    const thrown = await runInDurableObject(bucket(b), async (i: Shard) => {
      const self = i as unknown as { bucketAlarm?: () => Promise<void> };
      self.bucketAlarm = async () => {
        throw new Error("test: the alarm failed");
      };
      try {
        return await i.alarm().then(
          () => "ok",
          (e: unknown) => String(e),
        );
      } finally {
        delete self.bucketAlarm;
      }
    });
    expect(thrown).toContain("the alarm failed");
    expect(points.filter((p) => p.blobs?.[7] === `_dir:${b}` && p.blobs?.[3] === "_dir.alarm").map((p) => p.blobs![5])).toEqual(["error"]);
  });
});

describe("a `global` environment (row 7a′1's always-on rule)", () => {
  it("no report state, no fence, nothing sent: request, restore and migration paths unchanged", async () => {
    delete dirTest.layout;
    const s = `rj:${crypto.randomUUID().slice(0, 12)}`;
    const stub = byName(s) as unknown as Shard;
    // A fence would fail loudly here: none is called.
    dirTest.failFence = 1;
    // The first request: the shard's migration (its first boot) and a mutation.
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: s })).status).toBe(200);
    await fakeSchedule(s);
    const bookmark = (await stub.bookmarks(s))[0]!.bookmark;
    const p = await stub.restorePrepare(s, bookmark, "g");
    await sql(byName(s), "DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'");
    await evictDurableObject(byName(s));
    await (byName(s) as unknown as Shard).restoreFinish(s, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark, label: "g" });
    expect(dirTest.failFence).toBe(1);
    expect(await sql(byName(s), "SELECT k FROM _ember_rt_meta WHERE k LIKE 'dir_re%'")).toEqual([]);
  });
});
