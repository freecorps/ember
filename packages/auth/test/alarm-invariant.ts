/**
 * #372: the alarm invariant of an Auth shard (docs/design/auth-sharding.md "c2 as built" c2-15). One DO alarm serves
 * every component that has timed work on an Auth shard, and each of them arms it through the Auth class's `#armAt`
 * (the directory's `arm`): after an alarm run, the stored alarm must cover the earliest due item of all of them.
 *
 * - **Pending work** (any item below): the alarm is set, and no later than the earliest due time, or than 1 ms from
 *   now when that time is past (`#armAt` arms `max(at, now + 1)`, #561). One documented exception: D's check backs off 5 s when a home it asked
 *   did not answer (`reservations.ts`, `failed`), possible only when a check was due as the run began (`checkDue`).
 * - **Nothing pending**: any alarm, or none (an empty-handed alarm is allowed).
 *
 * An assertion over what the code left, never a decision: no code path reads `getAlarm()` to decide anything. The items
 * are read with their own SQL, not through the code's `next*` helpers, so a component the alarm forgets shows up here:
 *
 * - every per-pair queue's head (`_ember_auth_queue`: the directory's confirm/cancel/release, the references'
 *   `userRow`/`userDeleted`/`refDel`, the membership mirror's messages, c5b4's SSO index sets): its `next_at`;
 * - D's check (`_ember_auth_dir`): a disputed entry at once, a pending one 30 s after its `at`;
 * - the directory's retention: the oldest `_ember_auth_dir_seen` or `_ember_auth_req_grants` row, 10 minutes on;
 * - the references' retention and D-94's backfill (`refs.ts` `prune`): tombstones and dead refs 10 minutes on,
 *   registrations 60 s on, user meta tombstones 30 days on, the backfill's cursor 100 ms after its last batch;
 * - the daily audit (`dir_audit_at`), once a first alarm recorded it.
 *
 * The profile sync's outbox (`authOutbox`'s wrap, c5c) is not on `AUTH_SHARDS`: its own tests read its alarm
 * (`test/plugins/directory-outbox.test.ts`); c5c's inbox is the app shard's (runtime `Shard`).
 */
import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { PENDING_TIMEOUT_MS, TOMBSTONE_MS } from "../src/shards/directory.ts";
import { QUEUE_TABLE } from "../src/shards/queues.ts";
import { META_TOMBSTONE_MS, REF_TOMBSTONE_MS, REGISTRATION_MS, USER_TOMBSTONE_MS } from "../src/shards/refs.ts";

/** D's check's backoff when a home did not answer (`reservations.ts`: `Math.max(next, now + 5000)`). */
export const CHECK_BACKOFF_MS = 5000;
const DAY_MS = 86_400_000;
/** `refs.ts`'s `REP_PACE_MS` (internal there): the pause between two batches of D-94's backfill. */
const REP_PACE_MS = 100;

/** The tables every Auth shard at N > 1 creates at boot: a missing one means a rename the helper must follow. */
const TABLES = [QUEUE_TABLE, "_ember_auth_dir", "_ember_auth_dir_seen", "_ember_auth_req_grants", "_ember_auth_meta", "_ember_auth_refs", "_ember_auth_ref_tombs", "_ember_auth_ref_pending", "_ember_auth_ref_inflight", "_ember_auth_user_meta"];

export type Due = { what: string; at: number };
export type AlarmReading = { alarm: number | null; now: number; due: Due[]; earliest: number | null };

type Sql = DurableObjectStorage["sql"];
const rows = (sql: Sql, q: string, ...p: unknown[]) => sql.exec(q, ...p).toArray() as Array<Record<string, unknown>>;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Every due item of the Auth shard's components, read inside its DO (synchronous SQL). */
export function dueItems(sql: Sql, now: number): Due[] {
  const have = new Set(rows(sql, `SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => String(r.name)));
  const missing = TABLES.filter((t) => !have.has(t));
  if (missing.length) throw new Error(`alarm invariant: not an Auth shard at N > 1, or a table was renamed: ${missing.join(", ")}`);
  const due: Due[] = [];
  const add = (what: string, at: number | null) => void (at !== null && due.push({ what, at }));
  for (const r of rows(sql, `SELECT q."target", q."next_at", q."attempts" FROM "${QUEUE_TABLE}" q WHERE q."seq" = (SELECT MIN("seq") FROM "${QUEUE_TABLE}" WHERE "target" = q."target")`)) {
    add(`queue→${r.target} (attempts ${r.attempts})`, Number(r.next_at));
  }
  if (rows(sql, `SELECT 1 FROM "_ember_auth_dir" WHERE "disputed" = 1 LIMIT 1`).length) add("D's check: a dispute", now);
  add("D's check: a pending entry", num(rows(sql, `SELECT MIN("at") + ${PENDING_TIMEOUT_MS} AS t FROM "_ember_auth_dir" WHERE "state" = 1`)[0]?.t));
  add("directory retention", num(rows(sql, `SELECT MIN("at") + ${TOMBSTONE_MS} AS t FROM (SELECT "at" FROM "_ember_auth_dir_seen" UNION ALL SELECT "at" FROM "_ember_auth_req_grants")`)[0]?.t));
  add("refs: user tombstones", num(rows(sql, `SELECT MIN("at") + ${USER_TOMBSTONE_MS} AS t FROM "_ember_auth_ref_tombs"`)[0]?.t));
  add("refs: registrations", num(rows(sql, `SELECT MIN("at") + ${REGISTRATION_MS} AS t FROM (SELECT "at" FROM "_ember_auth_ref_pending" UNION ALL SELECT "at" FROM "_ember_auth_ref_inflight")`)[0]?.t));
  add("refs: dead references", num(rows(sql, `SELECT MIN("at") + ${REF_TOMBSTONE_MS} AS t FROM "_ember_auth_refs" WHERE "live" = 0`)[0]?.t));
  add("refs: user meta tombstones", num(rows(sql, `SELECT MIN("deletedAt") + ${META_TOMBSTONE_MS} AS t FROM "_ember_auth_user_meta" WHERE "deleted" = 1`)[0]?.t));
  const meta = (k: string) => rows(sql, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, k)[0]?.value;
  const cursor = meta("rep_backfill");
  if (typeof cursor === "string") add("refs: D-94's backfill", Number((JSON.parse(cursor) as { at: number }).at) + REP_PACE_MS);
  const audit = meta("dir_audit_at");
  if (audit !== undefined && audit !== null) add("the daily audit", Number(audit) + DAY_MS);
  return due.sort((a, b) => a.at - b.at);
}

/** The stored alarm and every due item, read together inside the DO. */
export async function readAlarm(storage: DurableObjectStorage): Promise<AlarmReading> {
  const now = Date.now();
  const due = dueItems(storage.sql, now);
  const alarm = await storage.getAlarm();
  return { alarm, now, due, earliest: due.length ? due[0]!.at : null };
}

/** Whether D's check had a due entry (the only case its 5 s backoff applies to the run that follows). */
export const checkDue = (r: Pick<AlarmReading, "due" | "now">): boolean => r.due.some((d) => d.what.startsWith("D's check") && d.at <= r.now);

/** The invariant's verdict on a reading: null when it holds, else what is wrong. */
export function alarmViolation(r: AlarmReading, o: { checkBackoff?: boolean } = {}): string | null {
  if (r.earliest === null) return null;
  const items = r.due.map((d) => `${d.what} @${d.at - r.now}ms`).join(", ");
  if (r.alarm === null) return `no alarm, with work pending: ${items}`;
  const bound = Math.max(r.earliest, r.now + 1, o.checkBackoff ? r.now + CHECK_BACKOFF_MS : -Infinity);
  return r.alarm > bound ? `alarm at ${r.alarm - r.now}ms, later than the earliest due item: ${items}` : null;
}

/** One alarm run's verdict, read inside its handler as it ended (after the Auth class's re-arm). */
export type RunVerdict = { shard: number; fired: boolean; startAlarm: number | null; reading: AlarmReading; violation: string | null; error?: string };
type Run = { shard: number | undefined; fired: boolean; retry?: boolean; storage: DurableObjectStorage; error?: unknown };

/**
 * The guard: every alarm run of an `AUTH_SHARDS` shard (workerd's or a test's) is checked as it ends, inside its
 * handler (`SHARDS_ALARM_RUN_HOOK`). `settled(k)` reads the invariant again from outside, with `runInDurableObject`,
 * once no run of `k` is in flight: a read while one runs is not a check (workerd answers `getAlarm()` with null until
 * the run re-arms), so it is counted as such (`midRun`) and read again after that run. Waits on the runs' own ends,
 * never on the clock, and always from inside the shard (`runInDurableObject`): a promise a Durable Object resolves
 * would carry the test on in that object's I/O context. Each shard keeps a timeline of its runs, reads and the
 * test's writes, quoted with a violation.
 *
 * No step assumes workerd runs one runnable before another: every wait is on an event the guard's hooks record (a run's
 * start or end), and a read that finds a run in flight is not taken as a check.
 */
export function alarmGuard(hookSymbol: symbol, stubOf: (k: number) => DurableObjectStub) {
  const verdicts: RunVerdict[] = [];
  const outside: Array<{ shard: number; reading: AlarmReading; violation: string | null }> = [];
  const midRun: Array<{ shard: number; reading: AlarmReading }> = [];
  const preStart: Array<{ shard: number; reading: AlarmReading; cleared?: boolean; firedBetween?: number }> = [];
  /** Per shard: the runs workerd fired that started so far, and the latest of them (by start) that ended. */
  const firedStarts = new Map<number, number>();
  const firedEnded = new Map<number, number>();
  const firedIndex = new WeakMap<object, number>();
  const firedWaiters = new Map<number, Array<{ after: number; wake: () => void }>>();
  /** Per shard, what its `settled` is waiting for: a test that times out there names it (`waiting()`). */
  const waiting = new Map<number, string>();
  const inFlight = new Map<number, number>();
  const waiters = new Map<number, Array<() => void>>();
  const ended: Array<(v: RunVerdict) => boolean> = [];
  const starts = new WeakMap<object, { alarm: number | null; checkBackoff: boolean }>();
  /** Per shard: whether its last run may have backed D's check off (the outside read allows it as the run did). */
  const backoff = new Map<number, boolean>();
  const timeline = new Map<number, string[]>();
  let t0 = 0;
  const note = (k: number, ev: string, alarm?: number | null) => {
    const now = Date.now();
    t0 ||= now;
    const line = `${now - t0} ${ev}${alarm === undefined ? "" : ` alarm=${alarm === null ? "none" : alarm - now}`}`;
    timeline.set(k, [...(timeline.get(k) ?? []).slice(-40), line]);
  };
  const hooks = globalThis as unknown as Record<symbol, unknown>;
  const hook = {
    async start(run: Run) {
      if (run.shard === undefined) return;
      inFlight.set(run.shard, (inFlight.get(run.shard) ?? 0) + 1);
      if (run.fired) {
        const i = (firedStarts.get(run.shard) ?? 0) + 1;
        firedStarts.set(run.shard, i);
        firedIndex.set(run, i);
      }
      const r = await readAlarm(run.storage);
      note(run.shard, `start ${run.fired ? `fired${run.retry ? " (retry)" : ""}` : "driven"} earliest=${r.earliest === null ? "none" : r.earliest - r.now}`, r.alarm);
      starts.set(run, { alarm: r.alarm, checkBackoff: checkDue(r) });
    },
    async end(run: Run) {
      if (run.shard === undefined) return;
      const s = starts.get(run);
      backoff.set(run.shard, s?.checkBackoff ?? false);
      try {
        const reading = await readAlarm(run.storage);
        const v: RunVerdict = { shard: run.shard, fired: run.fired, startAlarm: s?.alarm ?? null, reading, violation: alarmViolation(reading, { checkBackoff: s?.checkBackoff ?? false }) };
        if (run.error !== undefined) v.error = run.error instanceof Error ? run.error.message : String(run.error);
        note(run.shard, `end ${run.fired ? "fired" : "driven"} earliest=${reading.earliest === null ? "none" : reading.earliest - reading.now}${v.error ? ` threw ${v.error}` : ""}`, reading.alarm);
        verdicts.push(v);
        for (let i = ended.length - 1; i >= 0; i--) if (ended[i]!(v)) ended.splice(i, 1);
      } finally {
        const n = (inFlight.get(run.shard) ?? 1) - 1;
        inFlight.set(run.shard, n);
        const i = firedIndex.get(run);
        if (i !== undefined) {
          const last = Math.max(firedEnded.get(run.shard) ?? 0, i);
          firedEnded.set(run.shard, last);
          const ws = firedWaiters.get(run.shard) ?? [];
          firedWaiters.set(run.shard, ws.filter((w) => (w.after < last ? (w.wake(), false) : true)));
        }
        if (n === 0) for (const f of waiters.get(run.shard)?.splice(0) ?? []) f();
      }
    },
  };
  /** Resolves inside shard `k` (the caller awaits it there) once no run of it is in flight. */
  const idleHere = (k: number) => ((inFlight.get(k) ?? 0) === 0 ? Promise.resolve() : new Promise<void>((r) => waiters.set(k, [...(waiters.get(k) ?? []), r])));
  const idle = (k: number) => runInDurableObject(stubOf(k), () => idleHere(k));
  /** Resolves inside shard `k` once a run workerd fired that started after its `after`-th one has ended. */
  const firedAfterHere = (k: number, after: number) =>
    (firedEnded.get(k) ?? 0) > after ? Promise.resolve() : new Promise<void>((wake) => firedWaiters.set(k, [...(firedWaiters.get(k) ?? []), { after, wake }]));
  const g = {
    verdicts,
    outside,
    midRun,
    preStart,
    timeline,
    note,
    /** Every wait of `settled` still pending, one per shard (none: empty): an `afterEach` reports them when a test timed out there. */
    waiting: () => [...waiting.values()],
    /** Every violation so far (a run's, as it ended or threw, or an outside read's): none expected. */
    violations: () => [
      ...verdicts.filter((v) => v.violation || v.error).map((v) => ({ shard: v.shard, fired: v.fired, violation: v.violation, error: v.error })),
      ...outside.filter((v) => v.violation).map((v) => ({ shard: v.shard, outside: true, violation: v.violation })),
    ],
    install: () => void (hooks[hookSymbol] = hook),
    uninstall: () => void delete hooks[hookSymbol],
    /**
     * A wait for the next run of shard `k` to end (`fired`: only one workerd fired), registered now; `await` its
     * answer's `ended()` to get the verdict, awaited inside the shard.
     */
    nextEnd(k: number, fired?: boolean) {
      let got: RunVerdict | undefined;
      let wake: (() => void) | undefined;
      ended.push((v) => {
        if (v.shard !== k || (fired !== undefined && v.fired !== fired)) return false;
        got = v;
        wake?.();
        return true;
      });
      return { ended: () => runInDurableObject(stubOf(k), () => (got ? got : new Promise<RunVerdict>((r) => (wake = () => r(got!))))) };
    },
    idle,
    /**
     * Runs `fn` inside shard `k` once no alarm run of it is in flight (after the one that is, if one is): what it reads
     * or writes is not interleaved with a run's middle.
     */
    async quiet<T>(k: number, fn: (state: DurableObjectState) => T | Promise<T>): Promise<T> {
      for (;;) {
        const out = await runInDurableObject(stubOf(k), async (_i, state: DurableObjectState) => {
          await idleHere(k);
          if ((inFlight.get(k) ?? 0) > 0) {
            midRun.push({ shard: k, reading: await readAlarm(state.storage) });
            return { busy: true as const };
          }
          return { busy: false as const, value: await fn(state) };
        });
        if (!out.busy) return out.value;
      }
    },
    /**
     * The invariant read from outside shard `k` after its runs ended (recorded in `outside`, with its timeline).
     *
     * A read can fail it with no run in flight and no alarm lost: workerd takes a due alarm (`getAlarm()` answers null,
     * or another event's `#armAt`, reading that null, sets its own time) before the run it fires has started. Such a
     * read is not taken as a check, nor read again at once (which would assume workerd runs that handler before the
     * next request): `settled` waits for the event itself, a run workerd fires on `k` that starts after the read, to
     * end, then reads the invariant again; that second read is the check. A lost alarm fires no run: the test then
     * times out there, and `waiting()` names the shard and the read. `preStart` counts these reads, with the fired runs
     * that started between the two (`firedBetween`, asserted at least 1).
     */
    async settled(k: number): Promise<string | null> {
      const read = async (what: string) => {
        const { reading, fired } = await g.quiet(k, async (state) => {
          // Counted before the read: a run that starts during it is one the wait below may take.
          const fired = firedStarts.get(k) ?? 0;
          return { reading: await readAlarm(state.storage), fired };
        });
        const v = alarmViolation(reading, { checkBackoff: backoff.get(k) ?? false });
        note(k, `${what} earliest=${reading.earliest === null ? "none" : reading.earliest - reading.now}${v ? " VIOLATION" : ""}`, reading.alarm);
        return { reading, v, fired };
      };
      let r = await read("outside");
      if (r.v) {
        const p: (typeof preStart)[number] = { shard: k, reading: r.reading };
        preStart.push(p);
        waiting.set(k, `shard ${k}: an outside read failed the invariant with no run in flight (${r.v}), and no run workerd fired has ended since; shard ${k}'s timeline (ms, alarm relative to then):\n  ${(timeline.get(k) ?? []).join("\n  ")}`);
        note(k, "waiting for a run workerd fires");
        await runInDurableObject(stubOf(k), () => firedAfterHere(k, r.fired));
        waiting.delete(k);
        const first = r;
        r = await read("outside after that run");
        p.cleared = !r.v;
        // The wait above makes it at least 1 by construction; asserted all the same (and counted for the record).
        p.firedBetween = r.fired - first.fired;
        expect(
          p.firedBetween,
          `shard ${k}: no run workerd fired started between the read that failed (${first.v}; alarm ${first.reading.alarm === null ? "none" : first.reading.alarm - first.reading.now}) and the read again`,
        ).toBeGreaterThanOrEqual(1);
      }
      const violation = r.v && `${r.v}; shard ${k}'s timeline (ms, alarm relative to then):\n  ${(timeline.get(k) ?? []).join("\n  ")}`;
      outside.push({ shard: k, reading: r.reading, violation });
      return violation;
    },
  };
  return g;
}
export type AlarmGuard = ReturnType<typeof alarmGuard>;
