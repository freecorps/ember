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
import { AGG_DELAY_MS, dirTest, type DirBucket, type DirBucketStats } from "../src/directory.ts";
import { REFENCE_BACKOFF_MIN_MS, ShardReports, type ReportHost } from "../src/directory-report.ts";
import { setMetricsSink } from "../src/metrics.ts";
import type { Shard } from "../src/shard.ts";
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
  setMetricsSink(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const k of ["now", "random", "layout", "failFence"] as const) delete dirTest[k];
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
    expect(r.fenced({ epoch: 5, seq: 0 }, 0)).toBe(false);
    expect([r.pair(), r.refenceAt()]).toEqual([{ epoch: 0, seq: 2 }, 0]);
    reserved = false;
    expect(r.fenced({ epoch: 5, seq: 0 }, 0)).toBe(true);
    expect([r.pair(), r.refenceAt(), r.dueFrom()]).toEqual([{ epoch: 5, seq: 0 }, null, { epoch: 5, seq: 0 }]);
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
      return { during, outcome, after: inner(i).getMeta("dir_refence"), epoch: inner(i).getMeta("dir_report_epoch"), alarm: await state.storage.getAlarm() };
    });
    // Both fences committed at the bucket (1, then the failed prepare's 2); the shard adopted neither.
    expect(out).toMatchObject({ during: "an-earlier-restore", outcome: expect.stringContaining("the platform refused the restore"), after: "an-earlier-restore", epoch: null, alarm: expect.any(Number) });
    expect(await row(s)).toMatchObject({ epoch: 2, seq: 0 });
    // The alarm (the reservation over) pays the debt: a third fence, adopted, and the report under it.
    await runInDurableObject(byName(s), (i: Shard) => i.alarm());
    await until(() => own(s), (m) => m.dir_refence === null && m.dir_report_due === null, "the alarm's fence");
    expect(await row(s)).toMatchObject({ epoch: 3, seq: 1 });
    expect(b).toBe(13);
  });
});

describe("the counters and their D1 path (§7.1, CR1, DD11)", () => {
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
