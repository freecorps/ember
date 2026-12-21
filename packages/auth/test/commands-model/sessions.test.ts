/**
 * #235's session events (`sessions.ts`, model E, jobs in `jobs.ts`; docs/design/auth-commands.md §9, auth-sharding.md
 * §10.1's R17–R19 moved here by D-89): every reachable state of each job explored, E-hist at every apply, E-final,
 * E-quiescent and E-head from each state. The counts show each mechanism run (applies, resyncs by reason, audits,
 * switches, restores, the faults).
 *
 * The seeded bugs, each caught at its shortest path by the invariant it breaks:
 * - no gap timer (`gap-waits-for-operator`): a lost inbox entry is never replaced (E-final);
 * - a failing subscriber's entry dropped (`session-event-parks`): the user's state is lost (E-quiescent);
 * - a gap refused at the head of the pair's queue (`sev-refuse-at-head`): the pair never moves (E-final), or a user's
 *   gap holds up another user's events (E-head);
 * - the lowest entry applied without waiting for `last + 1`: a history the home never had (E-hist);
 * - a resync applied whatever its `sev` (`resync-overwrites-newer`): a late resync goes back (E-hist);
 * - no audit after the app shard's restore (`restore-without-audit`): events in the rewound window lost (E-quiescent);
 * - the switch keeping each user's `last`: the restored home's events refused as duplicates (E-final);
 * - the epoch ignored (one mark per source, #396's hazard): the restored home's rows acknowledged unseen (E-final);
 * - the audit ignoring the epoch: a user first sent under the restored numbering, below the mark, never resent
 *   (E-quiescent).
 * Under ten seconds.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { SESSIONS } from "./jobs.ts";
import { sessionsModel, type SessionsOptions, type SessionsSeed } from "./sessions.ts";

const run = (o: SessionsOptions, seed: SessionsSeed = {}) => explore(sessionsModel(o, seed));

describe("#235 model E: session events, every invariant holds", () => {
  it("a lost delivery, a lost inbox entry, a throwing subscriber (two users): the gap timer resyncs", () => {
    const r = run(SESSIONS.gap);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(1_069);
    expect(r.counts).toEqual({ "applied": 526, "failures": 69, "lost": 19, "lostEntries": 310, "resync:gap": 20, "resyncs": 28 });
  }, 60_000);
  it("a lost entry with two resync requests outstanding: the late resync is dropped", () => {
    const r = run(SESSIONS.resync);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(339);
    expect(r.counts).toEqual({ "applied": 44, "lostEntries": 32, "resync:gap": 48, "resyncs": 58 });
  }, 60_000);
  it("the app shard restored to a bookmark anywhere: the audit resends what the restore rewound", () => {
    const r = run(SESSIONS.appRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(10_208);
    expect(r.counts).toEqual({ "applied": 2_894, "audits": 1_394, "drops": 11, "lost": 337, "restore:T": 307, "resync:gap": 60, "resyncs": 1_106 });
  }, 60_000);
  it("a user deleted (userGone) around the app shard's restore", () => {
    const r = run(SESSIONS.gone);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(1_275);
    expect(r.counts).toEqual({ "applied": 230, "audits": 221, "lost": 55, "restore:T": 77, "resync:gap": 12, "resyncs": 56 });
  }, 60_000);
  it("the Auth shard restored to a bookmark anywhere (a newer epoch): the switch resets every user and resyncs", () => {
    const r = run(SESSIONS.authRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(59_301);
    expect(r.counts).toEqual({ "applied": 4_364, "lost": 2_328, "restore:H": 1_148, "resync:switch": 9_326, "resyncs": 13_084, "switches": 422 });
  }, 120_000);
  it("both restored, the app shard's after the Auth shard's: the audit of an older epoch resends every user", () => {
    const r = run(SESSIONS.both);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(5_687);
    expect(r.counts).toEqual({ "applied": 486, "audits": 954, "drops": 14, "restore:H": 101, "restore:T": 185, "resync:switch": 352, "resyncs": 648, "switches": 29 });
  }, 60_000);
});

describe("#235 model E: the residual (#396's double restore)", () => {
  it("the app shard restored and audited, then the Auth shard restored to before the audit's answers: reached", () => {
    const r = run(SESSIONS.doubleRestore);
    expect(r.failing?.violations[0]).toMatch(/^E-quiescent: [UV]: T holds null, H has \["a"\]/);
    const path = r.failing!.path;
    expect(path.indexOf("T restore")).toBeGreaterThan(-1);
    expect(path.indexOf("audit 0")).toBeGreaterThan(path.indexOf("T restore"));
    expect(path.at(-1)).toBe("H restore");
    expect(path.indexOf("H bookmark")).toBeLessThan(path.indexOf("audit 0"));
  }, 60_000);
});

describe("#235 model E: seeded bugs, each caught", () => {
  const cases: Array<[string, SessionsSeed, SessionsOptions, RegExp]> = [
    ["no gap timer", { noTimer: true }, SESSIONS.gap, /^E-final: U: T holds null, H has \["a","p"\]/],
    ["a failing subscriber's entry dropped (parked)", { parks: true }, SESSIONS.gap, /^E-quiescent: U: T holds null, H has \["a"\]/],
    ["a gap refused at the head of the pair's queue", { refuseAtHead: true }, SESSIONS.gap, /^E-final: no convergence within 300 steps/],
    ["a gap refused at the head: another user held up", { refuseAtHead: true }, SESSIONS.appRestore, /^E-head: no convergence within 300 steps/],
    ["the lowest entry applied without waiting", { noWait: true }, SESSIONS.gap, /^E-final: E-hist: after U's ev 2, the subscriber holds \["p"\], H had \["a","p"\]/],
    ["a resync applied whatever its sev", { resyncAny: true }, SESSIONS.resync, /^E-final: E-hist: U's sev went back from 3 to 2/],
    ["no audit after the app shard's restore", { noAudit: true }, SESSIONS.appRestore, /^E-quiescent: U: T holds null, H has \["a"\]/],
    ["the switch keeping each user's last", { switchKeepsSev: true }, SESSIONS.authRestore, /^E-final: U: T holds \["a"\], H has \["p"\]/],
    ["the epoch ignored (one mark per source)", { noEpoch: true }, SESSIONS.authRestore, /^E-final: U: T holds \["a"\], H has \["p"\]/],
    ["the audit ignoring the epoch", { auditIgnoresEpoch: true }, SESSIONS.both, /^E-quiescent: U: T holds null, H has \["b"\]/],
  ];
  for (const [name, seed, job, want] of cases) {
    it(name, () => {
      const r = run(job, seed);
      expect(r.failing?.violations[0]).toMatch(want);
    }, 60_000);
  }
  it("the audit ignoring the epoch: the restored home's first row sits below the restored mark", () => {
    const r = run(SESSIONS.both, { auditIgnoresEpoch: true });
    expect(r.failing!.path).toEqual(["H bookmark", "write V+a", "send", "deliver", "ack", "T bookmark", "H restore", "write U+b", "send", "deliver", "T restore"]);
  }, 60_000);
});
