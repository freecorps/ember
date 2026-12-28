/**
 * #235's create-then-reference wait (docs/design/auth-commands.md §4.2), model R: one app shard S issued two commands,
 * a user's create (to the user's home H) and a member naming that user (to its organization's shard O), explored
 * exhaustively (`checker.ts`). It models the rule that decides when O gives up on a user H has no trace of.
 *
 * **S** holds, in its SQLite, a row per command until its answer is recorded, and with the member's row `since`, which
 * every try carries: when the wait started. One call per command is waited on; a call S stops waiting on (a timeout) may
 * still be applied, and its answer is dropped. When a row is sent is free: that stands for any backoff, and for anything
 * else that holds its pair.
 * **H** answers O's registration: the user, or `unknown` while the create was not applied. It applies the create once,
 * and the create may fail for good (a conflict). While H is down, neither command gets anything from it.
 * **O** answers the member's stored result; `busy` while H is down; `ok` once H has the user; and on `unknown`, a retry
 * that says so, or, WAIT ticks after the `since` the try carried, the permanent failure.
 * **S records** a retry by the rule: only `unknown` starts the wait, and only once S's own create of the user is answered,
 * if it was issued before the member. With `behind` it was issued after, in the member's own pair, so it is not sent until
 * the member is answered: the member then fails after the wait, and R-fail and R-final's second half do not apply.
 *
 * Faults, each bounded per job: H goes down (coming back is the system's own step), a call timed out, a clock tick, a
 * bookmark of S and a restore to it, anywhere.
 *
 * Invariants: **R-fail** (every step): the member fails only if the user's create did. **R-final** (from every state,
 * completed with every fault off): both commands are answered, and the member's result is the create's.
 */
import { clone, completion, type Counts, type Model, type Step, type Violation } from "./checker.ts";

export type ReferencesSeed = {
  /** An outage's retry starts the wait too. */
  busyStarts?: boolean;
  /** The first `unknown` starts the wait though S's own create is not answered yet. */
  createIgnored?: boolean;
  /** A create issued after the member holds the wait too. */
  orderIgnored?: boolean;
  /** Nothing ever starts the wait. */
  neverStarts?: boolean;
};

export interface ReferencesOptions {
  ticks: number;
  outages: number;
  timeouts?: number;
  restore?: boolean;
  /** The member was issued before the create, both to one shard (O is H): the create waits behind it in the pair. */
  behind?: boolean;
}

/** How long O waits from `since` (60 s in the design). */
const WAIT = 1;

type Result = "ok" | "fail";
/** `live`: S still waits on it. Each command has one live call or answer at most. */
type Call = { live: boolean } & ({ of: "create" } | { of: "member"; since: number | null });
type Answer = { of: "create"; a: Result } | { of: "member"; a: Result | "busy" | "unknown" };
/** S's SQLite: the rows not answered yet, and the results recorded. */
type Disk = { create: Result | null; member: Result | null; since: number | null };
export interface State {
  t: number;
  s: Disk;
  saved: Disk | null;
  calls: Call[];
  /** The answers S waits on (a dropped one is never recorded, so it is not kept). */
  answers: Answer[];
  h: { up: boolean; create: Result | null };
  /** O's `seen` entry of the member. */
  o: Result | null;
  budget: { ticks: number; outages: number; timeouts: number; restore: number };
}

export function referencesModel(o: ReferencesOptions, seed: ReferencesSeed = {}): Model<State> {
  const initial = (): State => ({
    t: 0,
    s: { create: null, member: null, since: null },
    saved: null,
    calls: [],
    answers: [],
    h: { up: true, create: null },
    o: null,
    budget: { ticks: o.ticks, outages: o.outages, timeouts: o.timeouts ?? 0, restore: o.restore ? 1 : 0 },
  });
  const check = (x: State, out: Violation[]) => {
    if (!o.behind && x.o === "fail" && x.h.create !== "fail") out.push(`R-fail: the member failed with the user's create ${x.h.create === "ok" ? "applied" : "not applied yet"}`);
  };
  const step = (name: string, run: (x: State, c: Counts) => void, fault = false): Step<State> => ({ name, fault, run: (x, _out, c) => run(x, c) });

  const drop = (x: State, of: Call["of"]) => {
    for (const c of x.calls) if (c.of === of) c.live = false;
    x.answers = x.answers.filter((a) => a.of !== of);
  };

  const enabled = (st: State, completing = false): Step<State>[] => {
    const steps: Step<State>[] = [];
    for (const of of ["create", "member"] as const) {
      if (st.s[of] !== null || (o.behind && of === "create" && st.s.member === null)) continue;
      if (![...st.calls.filter((c) => c.live), ...st.answers].some((c) => c.of === of)) {
        steps.push(step(`send ${of}`, (x) => void x.calls.push(of === "create" ? { of, live: true } : { of, since: x.s.since, live: true })));
      } else if (st.budget.timeouts > 0) {
        steps.push(step(`timeout ${of}`, (x, c) => {
          drop(x, of);
          x.budget.timeouts--;
          c["timeouts"] = 1;
        }, true));
      }
    }
    st.calls.forEach((call, i) => {
      const late = call.live ? "" : " (late)";
      const reply = (x: State, a: Answer) => {
        x.calls.splice(i, 1);
        if (call.live) x.answers.push(a);
      };
      if (call.of === "create") {
        // A call to an H that is down never arrives: S sends again.
        if (!st.h.up) steps.push(step("lost create", (x) => void x.calls.splice(i, 1)));
        else for (const a of st.h.create ? [st.h.create] : (["ok", "fail"] as const)) {
          steps.push(step(`create ${a}${late}`, (x, c) => {
            if (x.h.create === null) c[`create:${a}`] = 1;
            x.h.create = a;
            reply(x, { of: "create", a });
          }));
        }
        return;
      }
      steps.push(step(`member${late}`, (x, c) => {
        let a: Extract<Answer, { of: "member" }>["a"];
        if (x.o !== null) a = x.o;
        else if (!x.h.up) a = "busy";
        else if (x.h.create === "ok") a = x.o = "ok";
        else if (call.since !== null && x.t - call.since >= WAIT) a = x.o = "fail";
        else a = "unknown";
        c[`member:${a}`] = 1;
        reply(x, { of: "member", a });
      }));
    });
    st.answers.forEach((ans, i) => {
      steps.push(step(`record ${ans.of}`, (x) => {
        x.answers.splice(i, 1);
        if (ans.a === "ok" || ans.a === "fail") {
          x.s[ans.of] = ans.a;
          return;
        }
        const starts = seed.neverStarts ? false : ans.a === "busy" ? seed.busyStarts : seed.createIgnored || (o.behind && !seed.orderIgnored) || x.s.create !== null;
        if (starts) x.s.since ??= x.t;
        else if (ans.a === "unknown" && !seed.busyStarts) x.s.since = null;
      }));
    });
    if (!st.h.up) steps.push(step("H up", (x) => void (x.h.up = true)));
    else if (st.budget.outages > 0) steps.push(step("H down", (x, c) => {
      x.h.up = false;
      x.budget.outages--;
      c["outages"] = 1;
    }, true));
    if (completing ? st.s.member === null : st.budget.ticks > 0) steps.push(step("tick", (x) => {
      x.t++;
      x.budget.ticks--;
    }, !completing));
    if (o.restore && st.saved === null && st.budget.restore > 0) steps.push(step("bookmark S", (x) => void (x.saved = clone(x.s)), true));
    if (st.saved !== null && st.budget.restore > 0) steps.push(step("restore S", (x, c) => {
      x.s = clone(x.saved!);
      drop(x, "create");
      drop(x, "member");
      x.budget.restore--;
      c["restores"] = 1;
    }, true));
    return steps;
  };

  const ORDER = ["H up", "record", "create", "lost", "send create", "member", "send member", "tick"];
  // The clock moves between two tries: the member's backoff.
  let tried = -1;
  const tries = (x: State) => enabled(x, true).filter((s) => s.name !== "send member" || tried !== x.t).map((s) => (s.name === "send member" ? { ...s, run: (y: State, out: Violation[], c: Counts) => ((tried = y.t), s.run(y, out, c)) } : s));
  // None is kept: `tried` is not in the state.
  const finish = completion({ check, enabled: tries }, ORDER, (st): Violation[] => {
    if (st.s.create === null || st.s.member === null) return [`R-final: a command has no answer (create ${st.s.create}, member ${st.s.member})`];
    return o.behind || st.s.create === st.s.member ? [] : [`R-final: the create ends ${st.s.create}, the member ${st.s.member}`];
  }, { memo: false, begin: () => void (tried = -1) });
  return { initial, enabled: (st) => enabled(st), check, finish, records: { s: {}, h: {} } };
}
