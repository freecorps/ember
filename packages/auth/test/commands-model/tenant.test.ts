/**
 * #235's tenant check (`tenant.ts`, model T, jobs in `jobs.ts`; docs/design/auth-commands.md §7): every interleaving
 * of each job's commands (from `org:X`, `user:U` and `global:main`) with, where it matters, a removal of U from X and
 * the membership mirror catching up; I-tenant at every write. The Auth shard checks each command against its stored
 * row and O's own rows, never against the command's claims or a copy; org authority never reaches a user row without
 * the opt-in, a system-only field, or a session beyond clearing its own org; a session's new active org and team pass
 * `set-active`'s checks.
 *
 * The seeded bugs, each caught by I-tenant: an org row authorized by the shard it lives on (two orgs share O); the new
 * `organizationId` not checked (a reparent into Y, a member created in Y); a membership read from the mirror (it lags
 * a removal); a row checked against the command's own `where`; a session pointed at any org, or at any team (B1), or anywhere by a
 * system source (`set-active`'s checks skipped for system only); org
 * authority over user rows without the opt-in (M3: create member(X, W), then write W); no field list (M5: an org sets
 * its own `stripeCustomerId`); a new team checked against an organization the session has left, or the old one's team kept
 * under a new organization; a row a hook moved; a team member row authorized without resolving its team's org. Under five seconds.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { TENANT } from "./jobs.ts";
import { tenantModel, type TenantOptions, type TenantSeed } from "./tenant.ts";

const run = (o: TenantOptions, seed: TenantSeed = {}) => explore(tenantModel(o, seed));

describe("#235 model T: what the Auth shard checks, and against what", () => {
  it("org-tier rows: X's own applied, Y's, the reparent and the system-only field refused; global:main writes any", () => {
    const r = run(TENANT.rows);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(128);
    expect(r.counts).toEqual({ "applied: main sets X's stripeCustomerId": 64, "applied: main updates mY": 32, "applied: X renames X": 8, "applied: X updates mX": 4, "refused: X moves mX to Y": 2, "refused: X sets X's stripeCustomerId": 16, "refused: X updates mY": 1 });
  });
  it("creates: member(X, W) applied, member(Y, W) and U in tY refused; W's user row refused without the opt-in", () => {
    const r = run(TENANT.members);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(52);
    expect(r.counts).toEqual({ "applied: X creates member(X, W)": 2, "refused: X adds U to tY": 26, "refused: X creates member(Y, W)": 13, "refused: X updates W": 5 });
  });
  it("sessions against U's removal from X: active org and team only where the user is a member, from the user and from global:main; X only clears its own", () => {
    const r = run(TENANT.sessions);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(35_586);
    expect(r.counts).toEqual({ "applied: main points sU at X/tX": 6_372, "applied: U points sU at X/tX": 42, "applied: X clears sU": 3_363, "refused: main points sU at X/tX": 5_940, "refused: main points sW at X": 2_358, "refused: U points sU at X/tX": 656, "refused: U points sU at X/tY": 1_257, "refused: U points sU at Y": 13, "refused: X clears sW": 393, "refused: X points sU at Y": 786 });
  });
  it("the opt-in: user rows written only while a member; M3's documented consequence (member(X, W), then W) applies", () => {
    const r = run(TENANT.optIn);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(169);
    expect(r.counts).toEqual({ "applied: X creates member(X, W)": 26, "applied: X updates U": 3, "applied: X updates W": 26, "refused: X updates U": 4, "refused: X updates W": 39 });
  });
  it("a session's organization or team alone, against each other: the active team is always the active organization's", () => {
    const r = run(TENANT.teams);
    expect(r.failing).toBeNull();
    expect({ states: r.states, counts: r.counts }).toEqual({ states: 919, counts: { "applied: U points sU at Y": 212, "applied: U sets sU's team to tX": 14, "applied: X clears sU": 118, "applied: main sets sU's team to tX": 46, "refused: U sets sU's team to tX": 106, "refused: X clears sU": 123, "refused: main sets sU's team to tX": 162 } });
  });
  it("a hook that moves the row to another organization: refused", () => {
    const r = run(TENANT.hooked);
    expect(r.failing).toBeNull();
    expect({ states: r.states, counts: r.counts }).toEqual({ states: 4, counts: { "refused: X creates member(X, W), moved to Y by a hook": 2, "refused: X updates mX, moved to Y by a hook": 1 } });
  });
});

describe("#235 model T: seeded bugs, each caught", () => {
  const cases: Array<[string, TenantSeed, TenantOptions, string, string[]]> = [
    ["an org row authorized by its shard, not its org", { shardNotOrg: true }, TENANT.rows, "I-tenant: X updates mY: org:X wrote a member row of Y (now Y)", []],
    ["the new organizationId not checked (a reparent)", { noReparentCheck: true }, TENANT.rows, "I-tenant: X moves mX to Y: org:X wrote a member row of X (now Y)", []],
    ["the new organizationId not checked (a create)", { noReparentCheck: true }, TENANT.members, "I-tenant: X creates member(Y, W): org:X wrote a member row of Y (now Y)", []],
    ["a row checked against the command's own where", { claimedOrg: true }, TENANT.rows, "I-tenant: X updates mY: org:X wrote a member row of Y (now Y)", []],
    ["a session checked against the command's own where", { claimedOrg: true }, TENANT.sessions, "I-tenant: X clears sW: org:X wrote a session whose active org is Y", []],
    ["no field list: an org sets its own stripeCustomerId", { noFieldList: true }, TENANT.rows, "I-tenant: X sets X's stripeCustomerId: org:X set organization X's stripeCustomerId (system-only)", []],
    ["org authority over user rows without the opt-in", { orgUserWrites: true }, TENANT.members, "I-tenant: X updates W: org:X wrote W's user row without the opt-in", []],
    ["a team member row authorized without its team's org", { teamMemberNoOrg: true }, TENANT.members, "I-tenant: X adds U to tY: org:X wrote a team member row of tY, a team of Y", []],
    ["a session pointed at any org", { sessionAnyOrg: true }, TENANT.sessions, "I-tenant: U points sU at Y: sU's active org set to Y, U not a member of Y when the write commits", []],
    ["a session pointed at any team", { sessionAnyTeam: true }, TENANT.sessions, "I-tenant: U points sU at X/tY: sU's active team set to tY, a team of Y, not of X", []],
    ["set-active's checks skipped for system sources", { systemSkipsSetActive: true }, TENANT.sessions, "I-tenant: main points sW at X: sW's active org set to X, W not a member of X when the write commits", []],
    ["a new team checked against an organization the session has left", { staleTeamCheck: true }, TENANT.teams, "I-tenant: U sets sU's team to tX: sU's active team set to tX, a team of X, not of Y", ["check U sets sU's team to tX"]],
    ["a new organization keeps the old one's team", { keepsTeam: true }, TENANT.teams, "I-tenant: U points sU at Y: sU's active org set to Y, tX of X still its active team", []],
    ["a row a hook moved is written", { hookUnchecked: true }, TENANT.hooked, "I-tenant: X updates mX, moved to Y by a hook: org:X wrote a member row of X (now Y)", []],
    ["a session's member check read from the mirror", { mirrorAuthorizes: true }, TENANT.sessions, "I-tenant: U points sU at X/tX: sU's active org set to X, U not a member of X when the write commits",
      ["remove U from X", "check U points sU at X/tX"]],
    ["a user row's member check read from the mirror", { mirrorAuthorizes: true }, TENANT.optIn, "I-tenant: X updates U: org:X wrote U's user row without U in X when the write commits",
      ["remove U from X", "check X updates U"]],
  ];
  for (const [name, seed, job, want, path] of cases) {
    it(`seeded: ${name}`, () => {
      const r = run(job, seed);
      expect(r.failing?.violations[0]).toBe(want);
      expect(r.failing!.path).toEqual(path);
    });
  }
});
