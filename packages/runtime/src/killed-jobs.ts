// Jobs whose turn is killed (#505, docs/design/partial-writes.md §11): a kill by the CPU or memory limit rolls back all
// that a job did, its attempt included. So once there is a sign of a kill, a turn stores which mutation jobs it is about
// to run (the marker) and makes that durable before it runs them; the turn that finds the marker counts the kill.
// Nothing is written while there is no sign. Running the jobs is the shard's (`alarm` in shard.ts).

import { DUE_TEST_FLAG } from "./due.ts";

/** @internal Tests only, read only under `DUE_TEST_FLAG` (the `due` and `cut` Vitest projects). */
export const jobKillTest: {
  /** True: the isolate dies in this job's transaction, after its handler ran (`ctx.abort()`), as a CPU kill does; an action's, before it runs. */
  kill?: ((fn: string, args: string) => boolean) | undefined;
  /** Each alarm turn as it begins: its kind, and whether the platform says it is a retry. */
  onTurn?: ((shard: string, kind: JobTurn, retry: boolean) => void) | undefined;
  /** Awaited with the `sync()` before a job: what a test interleaves there. */
  duringSync?: ((shard: string) => Promise<void> | void) | undefined;
  /** True: the isolate dies after the turn's jobs, before its other tasks. */
  afterJobs?: ((shard: string, kind: JobTurn) => boolean) | undefined;
} = {};
export const JOB_TEST_FLAG = DUE_TEST_FLAG;

/** `record`: it found a marker (a job's, or an inbox entry's), and runs no job and no subscriber. `suspect`: one suspect and nothing else. */
export type JobTurn = "normal" | "record" | "suspect";

/** The error of a job whose turn was killed while it ran. The platform does not say what killed it. */
export const JOB_KILLED = { code: "JobKilled", message: "the shard stopped while this job was running (its CPU or memory limit, or a restart)" };
/** A due job this late is a sign of a kill by itself: a kill leaves the row as it was, so it only gets later (§11.1). */
export const LATE_JOB_MS = 5_000;
/** A turn starts no further suspect once it has taken this long: the CPU limit is counted over the whole turn (§11.2). */
export const SUSPECTS_TURN_MS = 5_000;

/** The stored error of a kill whose text does not fit in its job's row: an empty text takes the room of a null. */
export const KILLED_NO_ROOM = "";
/** The job's last attempt was a kill (in SQL and here): only the second in a row may fail it for good. */
export const KILLED_SQL = `COALESCE(last_error = '${KILLED_NO_ROOM}' OR last_error LIKE '${JOB_KILLED.code}:%', FALSE)`;
export const wasKilled = (job: Record<string, unknown>): boolean => job.last_error === KILLED_NO_ROOM || String(job.last_error ?? "").startsWith(`${JOB_KILLED.code}:`);

/** A job: its row, and its id, since SQLite gives the row number of a deleted last row to the next one. */
export type JobKey = [row: number, jobId: string | null];
export const jobKey = (job: Record<string, unknown>): JobKey => [job.id as number, (job.job_id as string | null) ?? null];

interface Stored {
  /** The marker: the jobs a turn was about to run together, `alone` when that turn ran nothing else. */
  run?: { jobs: JobKey[]; alone: boolean };
  /** Jobs that run alone from now on, until they commit, throw, are cancelled or fail for good. */
  suspects: JobKey[];
}

/** One row of the shard's meta table, absent while there is no sign of a kill. */
const META = "jobs_inflight";
interface KillHost {
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  inTransaction(): boolean;
}

/** An entry of an auth inbox (profile sync's or session events') whose subscriber is about to run: its row's own key. */
export interface SubscriberMark {
  lane: "profile" | "session";
  userId: string;
  source: number;
  key: string;
}
/** The error of an `action({ atMostOnce: true })` whose run was lost after it began, or as it was about to. */
export const JOB_LOST = { code: "JobLost", message: "the run began, or was about to, and its end was never reported; it may have done its work, and is not run again (atMostOnce)" };
/**
 * In `last_error` of a `running` row: an `atMostOnce` run that began, wherever it runs. In the row, since the version of the
 * app that ends it may not have the function, or the option, any more.
 */
export const BEGAN_ONCE = "atMostOnce: the run began";
export const beganOnce = (job: Record<string, unknown>): boolean => job.state === "running" && job.last_error === BEGAN_ONCE;
/** The platform ends a Queue consumer's invocation, and an alarm, after this long: with all that it runs. */
export const INVOCATION_MS = 15 * 60_000;
/** What a job started within the first seconds has left of it: a longer lease asks for no more. */
const INVOCATION_LEFT_MS = INVOCATION_MS - 30_000;
/** Whether an `atMostOnce` run may start now, in an invocation since `from`: one cut off with it is lost for good. */
export const fitsInvocation = (from: number, leaseMs: number): boolean => from + INVOCATION_MS - Date.now() >= Math.min(leaseMs, INVOCATION_LEFT_MS);
/** The error of an inbox entry whose subscriber was running when the shard stopped (#235). */
export const SUBSCRIBER_KILLED = { code: "SubscriberKilled", message: "the shard stopped while this subscriber was running (its CPU or memory limit, or a restart)" };
export const subscriberKilled = (error: string | null): boolean => error?.startsWith(`${SUBSCRIBER_KILLED.code}:`) ?? false;

/**
 * The same for the auth inboxes' subscribers: one entry, since they run one by one once there is a sign of a kill. An entry
 * never fails for good, so its kill is always counted: a deploy in its place costs it one backoff.
 */
export class SubscriberKills {
  private static readonly META = "auth_inflight";
  private none = false;

  constructor(private readonly host: KillHost) {}

  read(): SubscriberMark | null {
    if (this.none) return null;
    const v = this.host.getMeta(SubscriberKills.META);
    this.none = v === null && !this.host.inTransaction();
    return v === null ? null : (JSON.parse(v) as SubscriberMark);
  }
  mark(m: SubscriberMark): void {
    this.none = false;
    this.host.setMeta(SubscriberKills.META, JSON.stringify(m));
  }
  clear(): void {
    this.host.deleteMeta(SubscriberKills.META);
  }
}

export class JobKills {
  /** A read outside a transaction found no row, and none was written since: what one reads inside may be undone. */
  private none = false;

  constructor(private readonly host: KillHost) {}

  read(): Stored | null {
    if (this.none) return null;
    const v = this.host.getMeta(META);
    this.none = v === null && !this.host.inTransaction();
    return v === null ? null : (JSON.parse(v) as Stored);
  }

  save(st: Stored): void {
    this.none = false;
    if (st.run || st.suspects.length) this.host.setMeta(META, JSON.stringify(st));
    else this.host.deleteMeta(META);
  }

  mark(jobs: JobKey[], alone: boolean): void {
    this.save({ suspects: this.read()?.suspects ?? [], run: { jobs, alone } });
  }

  /** In the transaction of the marked jobs' outcome: the marker goes, and `ended` are no suspects any more. */
  done(ended: ReadonlyArray<Record<string, unknown>>): void {
    const st = this.read();
    if (!st) return;
    const rows = new Set(ended.map((j) => j.id as number));
    this.save({ suspects: st.suspects.filter(([row]) => !rows.has(row)) });
  }
}
