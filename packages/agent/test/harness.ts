// The agent component on the real engine (node:sqlite) with a small job runner standing in for the runtime's scheduler
// (as in packages/workflows): mutation jobs run in the engine, action jobs run their handler with an ActionCtx that
// resolves references like the runtime does. `live()` is a subscription: it re-runs when a commit touches its read
// set and keeps the size of the patch the protocol would send (vdiff / rowdiff, else the whole value).
import { checkAccess, composeApp, createEngine, resolveReference, splitFunctionName, type Job, type ScheduledFunction } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { encodeJson, rowDiff, valueDiff } from "@freecorps/ember-values";

export const T0 = 1_700_000_000_000;

export function harness(def: {
  schema: any;
  functions: any;
  app: any;
  env?: Record<string, unknown>;
  /** Engine limits (`createEngine({ limits })`: a lower `documentSize`, say). */
  limits?: Record<string, number>;
  /** Called before each `ctx.runMutation` of an action: a promise holds that call back (a slow RPC). */
  beforeMutation?: (name: string, args: unknown) => Promise<void> | undefined;
  /**
   * Gives the engine a `ctx.scheduler.get` reader over this runner's jobs (as the runtime's `_jobs`): pending until
   * run, then success or failed (a job runs once here: no retries), canceled. `forgetJob` drops one (past retention).
   */
  jobStates?: boolean;
  /** The database of another harness: the same shard, opened by another release of the app. */
  driver?: ReturnType<typeof createNodeSqliteDriver>;
}) {
  let now = T0;
  const composed = composeApp({ schema: def.schema, functions: def.functions, app: def.app });
  const driver = def.driver ?? createNodeSqliteDriver();
  const states = new Map<string, { job: Job; at: number; state: ScheduledFunction["state"]; attempts: number }>();
  const scheduledFunctions = {
    get: (id: string): ScheduledFunction | null => {
      const s = states.get(id);
      return s ? { id, _creationTime: s.at, name: s.job.fn, args: s.job.args, scheduledTime: s.job.runAt, state: s.state, attempts: s.attempts } : null;
    },
    list: () => [],
  };
  const engine = createEngine({ ...(def.jobStates ? { scheduledFunctions } : {}), schema: composed.schema, functions: composed.functions, driver, now: () => now, ...(def.limits ? { limits: def.limits } : {}) });
  engine.migrate();
  const fns = new Map(Object.entries(composed.functions));
  let jobs: Job[] = [];
  const subs: Live[] = [];
  const commit = (r: { scheduled: Job[]; cancelled: string[]; changes: any[] }) => {
    jobs.push(...r.scheduled);
    jobs = jobs.filter((j) => !r.cancelled.includes(j.id));
    for (const j of r.scheduled) states.set(j.id, { job: j, at: now, state: { kind: "pending" }, attempts: 0 });
    for (const id of r.cancelled) {
      const s = states.get(id);
      if (s?.state.kind === "pending") s.state = { kind: "canceled" };
    }
    for (const s of subs) s.onCommit(r.changes);
  };
  /** node:sqlite usage (rows returned / changed) of every mutation and query, by function. */
  const counters = new Map<string, { calls: number; rowsRead: number; rowsWritten: number }>();
  const count = (name: string, u: { rowsRead: number; rowsWritten: number } | undefined) => {
    const c = counters.get(name) ?? { calls: 0, rowsRead: 0, rowsWritten: 0 };
    counters.set(name, { calls: c.calls + 1, rowsRead: c.rowsRead + (u?.rowsRead ?? 0), rowsWritten: c.rowsWritten + (u?.rowsWritten ?? 0) });
  };
  const mutate = (name: string, args: unknown) => {
    const r = engine.runMutation(name, args);
    count(name, r.usage);
    commit(r);
    return r.value;
  };
  const query = (name: string, args: unknown) => {
    const r = engine.runQuery(name, args ?? {});
    count(name, r.usage);
    return r.value;
  };
  const ctxFor = (name: string): any => {
    const path = splitFunctionName(name).path;
    const res = (ref: unknown) => {
      const r = resolveReference(path, ref as any);
      checkAccess(fns as any, r);
      return r.name;
    };
    return {
      runQuery: async (ref: unknown, a?: unknown) => query(res(ref), a ?? {}),
      runMutation: async (ref: unknown, a?: unknown) => {
        const n = res(ref);
        const hold = def.beforeMutation?.(n, a ?? {});
        if (hold) await hold;
        return mutate(n, a ?? {});
      },
      runAction: async (ref: unknown, a?: unknown) => runAction(res(ref), a ?? {}),
      env: def.env ?? {},
      now,
      storage: { getUrl: async (id: string) => `https://files.test/${id}` },
      shard: "global:main",
    };
  };
  const runAction = async (name: string, args: unknown) => (fns.get(name) as any).handler(ctxFor(name), args);
  /** Runs due jobs in run_at order until none is due. */
  const tick = async (limit = 200) => {
    for (let i = 0; i < limit; i++) {
      const due = jobs.filter((j) => j.runAt <= now).sort((a, b) => a.runAt - b.runAt)[0];
      if (!due) return i;
      jobs = jobs.filter((j) => j !== due);
      const st = states.get(due.id);
      if (st) st.attempts++;
      try {
        if (due.kind === "mutation") mutate(due.fn, due.args);
        else await runAction(due.fn, due.args);
        if (st) st.state = { kind: "success" };
      } catch (e) {
        // Never prints the thrown value (a cyclic one, a throwing `toString`): the test sees it as thrown.
        if (st) st.state = { kind: "failed", error: e instanceof Error ? e.message : "thrown" };
        throw e;
      }
    }
    throw new Error("tick: too many jobs");
  };

  class Live {
    value: any;
    readSet: any;
    reruns = 0;
    /** Rows read by the re-runs (engine usage). */
    rowsRead = 0;
    /** Most deltas one re-run returned. */
    maxStreams = 0;
    patches: Array<{ bytes: number; kind: "vdiff" | "diff" | "value"; frame: string }> = [];
    constructor(
      readonly fn: string,
      readonly args: unknown,
    ) {
      const r = engine.runQuery(fn, args);
      this.value = r.value;
      this.readSet = r.readSet;
    }
    onCommit(changes: any[]) {
      if (!changes.length || !engine.matches(this.readSet, changes)) return;
      this.reruns++;
      const r = engine.runQuery(this.fn, this.args);
      this.rowsRead += r.usage?.rowsRead ?? 0;
      this.maxStreams = Math.max(this.maxStreams, (r.value as { streams?: unknown[] })?.streams?.length ?? 0);
      this.readSet = r.readSet;
      const prev = this.value;
      this.value = r.value;
      const whole = encodeJson({ qid: 1, value: r.value });
      const vd = valueDiff(prev, r.value);
      const rd = vd ? null : rowDiff(prev, r.value);
      const change = vd ? encodeJson({ qid: 1, vdiff: vd }) : rd ? encodeJson({ qid: 1, diff: rd }) : whole;
      const kind = vd ? "vdiff" : rd ? "diff" : "value";
      if (change.length >= whole.length) this.patches.push({ bytes: whole.length, kind: "value", frame: whole });
      else this.patches.push({ bytes: change.length, kind, frame: change });
    }
    close() {
      subs.splice(subs.indexOf(this), 1);
    }
  }
  return {
    engine,
    driver,
    counters,
    jobs: () => jobs,
    mutate,
    query,
    tick,
    runAction,
    advance: (ms: number) => (now += ms),
    forgetJob: (id: string) => states.delete(id),
    /** A failed job waits for its next attempt, as in the runtime. */
    waitJob: (id: string) => void (states.get(id)!.state = { kind: "pending" }),
    live: (fn: string, args: unknown) => {
      const l = new Live(fn, args);
      subs.push(l);
      return l;
    },
    sql: (s: string) => driver.exec(s).rows,
  };
}
