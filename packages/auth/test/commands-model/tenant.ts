/**
 * #235's tenant check (docs/design/auth-commands.md §7), model T: what the Auth shard that applies a command checks,
 * and against what, explored exhaustively (`checker.ts`) against a concurrent membership removal. It models the rule,
 * not the code.
 *
 * Organizations X and Y live on one Auth shard O (two orgs often share one at N > 1), with their org-tier rows: member
 * rows mX (user U in X) and mY (user W in Y), teams tX (of X) and tY (of Y), the team member row tmU (U in tX), and the
 * organization rows themselves (a `name`, and a `stripeCustomerId` that is `input: false` and system-only, §7.3). Users
 * U and W, and their sessions sU (active org X) and sW (active org Y), live on the users' homes. The membership mirror
 * (auth-sharding.md §6.4) is a copy of each user's orgs that catches up with O's member rows some steps later.
 *
 * Commands, each committed at its source before the run starts, come from `org:X` (an app shard with org authority over
 * X), `user:U` (user authority over U) and `global:main` (system authority); a job picks a few (`TENANT_COMMANDS`), and
 * `optIn` turns on `ember.commands.orgMemberUsers` (§7.1: org authority over its members' user rows, off by default).
 * A session's organization or team may also be set alone (`teams`, where U is in X and Y): a new team is checked against
 * the session's stored organization, which may change between the check and the write, and a new organization ends the
 * team active under the old one. A `before` hook of the app may move the row the command writes (`hooked`).
 *
 * Each command is applied in up to two steps, as §7.2 places them: a check outside any transaction, which reads O's own
 * rows (for a user row written by an org, the member row of (X, user); for a session's new active org, the member row
 * of (session user, org), `set-active`'s check; for its new active team, the user's team member row), then the
 * transaction, which reads the stored row, checks it with the check's reads, and writes. A removal of U from X at O
 * (mX deleted) and the mirror catching up interleave anywhere.
 *
 * **I-tenant** (at every write), the property itself:
 * - `org:X` writes an org-tier row only when the row's organization is X before and after the write (a team member
 *   row's organization is its team's), never sets a system-only field, writes a session only to clear its active org
 *   when that org is X, and writes a user row only under the opt-in, with the user in X when the write commits;
 * - `user:U` writes only U's own rows;
 * - from `user:U` or `global:main` alike, a session's new active org has the session's user as a member when the write
 *   commits, and its new active team is a team of that org with the user in it (`set-active`'s checks run for every
 *   source, system included);
 * - whoever writes it, a session's active team is a team of its active organization;
 * - "a member when the write commits" exempts exactly §7.2's documented residual: a read of O's own rows, made after the
 *   command committed and before the write, saw the membership, and the removal came after that read.
 * Apart from sessions, `global:main` may write any row here.
 */
import { clone, type Counts, type Model, type Step, type Violation } from "./checker.ts";

export type TenantSeed = {
  /** An org-tier row is authorized when it lives on the caller's org's Auth shard (not by its own organization). */
  shardNotOrg?: boolean;
  /** The stored row's org is checked, the write's new `organizationId` is not (an update's or a create's). */
  noReparentCheck?: boolean;
  /** A membership is read from the membership mirror (a copy), not from O's member rows. */
  mirrorAuthorizes?: boolean;
  /** The row is checked against the command's own `where` (what the caller claims), not the stored row. */
  claimedOrg?: boolean;
  /** A session's new `activeOrganizationId` is written without `set-active`'s member check, from any source (B1). */
  sessionAnyOrg?: boolean;
  /** A session's new `activeTeamId` is written without checking its team's org and the user's team membership (B1). */
  sessionAnyTeam?: boolean;
  /** Org authority covers its members' user rows without the opt-in (M3: create member(X, W), then write W). */
  orgUserWrites?: boolean;
  /** No field list: an org command may set an `input: false`, system-only field (M5: `stripeCustomerId`). */
  noFieldList?: boolean;
  /** A team member row is authorized without resolving its team's organization (it has no `organizationId`). */
  teamMemberNoOrg?: boolean;
  /** `set-active`'s checks skipped for system sources only (a session pointed anywhere by `global:main`). */
  systemSkipsSetActive?: boolean;
  /** A new team's check is kept though the session's stored organization changed since. */
  staleTeamCheck?: boolean;
  /** A session's new organization leaves the team of the old one active. */
  keepsTeam?: boolean;
  /** The row a `before` hook moved to another organization is written as the hook left it. */
  hookUnchecked?: boolean;
};

type Org = "X" | "Y";
type User = "U" | "W";
type Team = "tX" | "tY";
type Sess = "sU" | "sW";
type Src = "org:X" | "user:U" | "global:main";
type Cmd =
  | { src: Src; model: "member"; row: string; claim: Org; create?: { org: Org; user: User }; setOrg?: Org; hookOrg?: Org }
  | { src: Src; model: "teamMember"; row: string; create: { team: Team; user: User } }
  | { src: Src; model: "organization"; row: Org; claim: Org; field: "name" | "stripeCustomerId" }
  | { src: Src; model: "user"; row: User }
  | { src: Src; model: "session"; row: Sess; claim: Org; /** Absent: the stored one stays. */ org?: Org | null; team?: Team };

/** Every command a job may pick, by name (each job's list keeps its state space small). */
export const TENANT_COMMANDS = {
  // Org-tier rows and their fields (M5).
  "X updates mY": { src: "org:X", model: "member", row: "mY", claim: "X" },
  "X moves mX to Y": { src: "org:X", model: "member", row: "mX", claim: "X", setOrg: "Y" },
  "X updates mX": { src: "org:X", model: "member", row: "mX", claim: "X" },
  "X renames X": { src: "org:X", model: "organization", row: "X", claim: "X", field: "name" },
  "X sets X's stripeCustomerId": { src: "org:X", model: "organization", row: "X", claim: "X", field: "stripeCustomerId" },
  "main updates mY": { src: "global:main", model: "member", row: "mY", claim: "Y" },
  "main sets X's stripeCustomerId": { src: "global:main", model: "organization", row: "X", claim: "X", field: "stripeCustomerId" },
  // Member and team member creates, user rows (M3, minor 2).
  "X creates member(X, W)": { src: "org:X", model: "member", row: "mXW", claim: "X", create: { org: "X", user: "W" } },
  "X creates member(Y, W)": { src: "org:X", model: "member", row: "mYW", claim: "X", create: { org: "Y", user: "W" } },
  "X adds U to tY": { src: "org:X", model: "teamMember", row: "tmUY", create: { team: "tY", user: "U" } },
  "X updates W": { src: "org:X", model: "user", row: "W" },
  "X updates U": { src: "org:X", model: "user", row: "U" },
  // Sessions (B1).
  "U points sU at X/tX": { src: "user:U", model: "session", row: "sU", claim: "X", org: "X", team: "tX" },
  "U points sU at Y": { src: "user:U", model: "session", row: "sU", claim: "X", org: "Y" },
  "U points sU at X/tY": { src: "user:U", model: "session", row: "sU", claim: "X", org: "X", team: "tY" },
  "X clears sU": { src: "org:X", model: "session", row: "sU", claim: "X", org: null },
  "X clears sW": { src: "org:X", model: "session", row: "sW", claim: "X", org: null },
  "X points sU at Y": { src: "org:X", model: "session", row: "sU", claim: "X", org: "Y" },
  "main points sW at X": { src: "global:main", model: "session", row: "sW", claim: "Y", org: "X" },
  "main points sU at X/tX": { src: "global:main", model: "session", row: "sU", claim: "X", org: "X", team: "tX" },
  // A session's organization or team alone, U in both organizations.
  "U sets sU's team to tX": { src: "user:U", model: "session", row: "sU", claim: "X", team: "tX" },
  "main sets sU's team to tX": { src: "global:main", model: "session", row: "sU", claim: "X", team: "tX" },
  // The app's hook moves the row (§7.2).
  "X updates mX, moved to Y by a hook": { src: "org:X", model: "member", row: "mX", claim: "X", hookOrg: "Y" },
  "X creates member(X, W), moved to Y by a hook": { src: "org:X", model: "member", row: "mXW", claim: "X", create: { org: "X", user: "W" }, hookOrg: "Y" },
} satisfies Record<string, Cmd>;
export type TenantCommand = keyof typeof TENANT_COMMANDS;

export interface TenantOptions {
  commands: TenantCommand[];
  /** `ember.commands.orgMemberUsers` on. */
  optIn?: boolean;
  /** The removal of U from X (and the mirror catching up) interleaves. */
  removal?: boolean;
  /** U is a member of Y too, and sU starts with tX active. */
  both?: boolean;
}

/** A check's reads: what it saw (`mem`, `team`), and whether O's own rows said so at that moment (`memTrue`). */
type Check = { mem: boolean; memTrue: boolean; team: boolean; /** The organization it was made for. */ org: Org };
export interface State {
  members: Record<string, { org: Org; user: User }>;
  teamMembers: Record<string, { team: Team; user: User }>;
  stripe: Record<Org, string>;
  sessions: Record<Sess, { org: Org | null; team: Team | null }>;
  /** Each user's orgs, as the membership mirror has them (a copy). */
  mirror: Record<User, Org[]>;
  removed: boolean;
  cmds: Array<{ checked: Check | null; done: null | "applied" | "refused" }>;
}

const TEAMS: Record<Team, Org> = { tX: "X", tY: "Y" };
const OWNER: Record<Sess, User> = { sU: "U", sW: "W" };

export function tenantModel(o: TenantOptions, seed: TenantSeed = {}): Model<State> {
  const cmds: Array<Cmd & { name: string }> = o.commands.map((name) => ({ name, ...(TENANT_COMMANDS[name] as Cmd) }));
  const initial = (): State => ({
    members: { mX: { org: "X", user: "U" }, mY: { org: "Y", user: "W" }, ...(o.both ? { mYU: { org: "Y" as const, user: "U" as const } } : {}) },
    teamMembers: { tmU: { team: "tX", user: "U" } },
    stripe: { X: "cus_X", Y: "cus_Y" },
    sessions: { sU: { org: "X", team: o.both ? "tX" : null }, sW: { org: "Y", team: null } },
    mirror: { U: o.both ? ["X", "Y"] : ["X"], W: ["Y"] },
    removed: false,
    cmds: cmds.map(() => ({ checked: null, done: null })),
  });
  const memberOn = (x: State, user: User, org: Org) => Object.values(x.members).some((m) => m.user === user && m.org === org);
  const inTeam = (x: State, team: Team, user: User) => Object.values(x.teamMembers).some((t) => t.team === team && t.user === user);
  const mirrorOf = (x: State): Record<User, Org[]> => {
    const out: Record<User, Org[]> = { U: [], W: [] };
    for (const m of Object.values(x.members)) if (!out[m.user].includes(m.org)) out[m.user].push(m.org);
    for (const u of ["U", "W"] as const) out[u].sort();
    return out;
  };
  const isSet = (y: unknown) => y !== undefined && y !== null;
  /** The organization a session command leaves active: its own, or the stored one. */
  const activeOf = (x: State, cmd: Cmd & { model: "session" }): Org | null => (cmd.org === undefined ? x.sessions[cmd.row].org : cmd.org);
  /** The (user, org) and (user, team) a command's check reads, when it has one. */
  const needs = (x: State, cmd: Cmd): { user: User; org: Org; team?: Team } | null => {
    if (cmd.model === "user" && cmd.src === "org:X") return { user: cmd.row, org: "X" };
    const org = cmd.model === "session" ? activeOf(x, cmd) : null;
    if (cmd.model === "session" && (isSet(cmd.org) || cmd.team) && org !== null) return { user: OWNER[cmd.row], org, ...(cmd.team ? { team: cmd.team } : {}) };
    return null;
  };

  /** The team a session command leaves active: its own, or the stored one while the organization stays. */
  const teamAfter = (x: State, cmd: Cmd & { model: "session" }): Team | null => {
    const s = x.sessions[cmd.row];
    return cmd.team ?? (cmd.org === undefined || cmd.org === s.org || seed.keepsTeam ? s.team : null);
  };

  /** The Auth shard's rule (§7.2), in the command's transaction, with the check's reads. */
  const decide = (x: State, cmd: Cmd, ch: Check | null): boolean => {
    // System authority: any row, but a session's new active org or team passes `set-active`'s checks too.
    const setActive = (c: Cmd & { model: "session" }): boolean => {
      if (cmd.src === "global:main" && seed.systemSkipsSetActive) return true;
      if (isSet(c.org) && !seed.sessionAnyOrg && !ch!.mem) return false;
      // The organization the check was made for: the stored one, unless it changed since (seeded).
      const org = seed.staleTeamCheck && c.org === undefined && ch ? ch.org : activeOf(x, c);
      if (c.team !== undefined && !seed.sessionAnyTeam && (TEAMS[c.team] !== org || !ch!.team)) return false;
      return true;
    };
    if (cmd.src === "global:main") return cmd.model === "session" ? setActive(cmd) : true;
    const caller = cmd.src === "org:X" ? "X" : null;
    // An org-tier row: its stored org (seeded: the caller's claim, or the shard it lives on), and its new org.
    const orgRow = (stored: Org | undefined, next: Org | undefined): boolean => {
      if (caller === null) return false;
      const owner = seed.claimedOrg && "claim" in cmd ? cmd.claim : stored;
      // Both orgs live on O here, so "on the caller's org's shard" holds for every org-tier row.
      const rowOk = seed.shardNotOrg || owner === undefined || owner === caller;
      const newOk = seed.noReparentCheck || next === undefined || next === caller;
      return rowOk && newOk;
    };
    switch (cmd.model) {
      case "member": {
        // After the write: a hook has not moved the row (`tenantFields`).
        if (cmd.hookOrg !== undefined && !seed.hookUnchecked && cmd.hookOrg !== (cmd.create?.org ?? cmd.setOrg ?? cmd.claim)) return false;
        if (cmd.create) return x.members[cmd.row] === undefined && orgRow(undefined, cmd.create.org);
        const m = x.members[cmd.row];
        return m !== undefined && orgRow(m.org, cmd.setOrg);
      }
      case "teamMember":
        // Routed by `teamId`; checked by resolving the team's organization on O (minor 2).
        return caller !== null && (seed.teamMemberNoOrg || orgRow(undefined, TEAMS[cmd.create.team]));
      case "organization":
        if (cmd.field === "stripeCustomerId" && !seed.noFieldList) return false;
        return orgRow(cmd.row, undefined);
      case "user":
        if (cmd.src === "user:U") return cmd.row === "U";
        return (!!o.optIn || !!seed.orgUserWrites) && ch!.mem;
      case "session": {
        const s = x.sessions[cmd.row];
        if (cmd.src === "org:X") {
          // Org authority may only clear the field, and only on a session whose active org is its own.
          const stored = seed.claimedOrg ? cmd.claim : s.org;
          return stored === "X" && (cmd.org === null || !!seed.sessionAnyOrg);
        }
        return OWNER[cmd.row] === "U" && setActive(cmd);
      }
    }
  };

  /** I-tenant, on the write about to be made (the property, not the rule). */
  const iTenant = (x: State, cmd: Cmd & { name: string }, ch: Check | null, out: Violation[]) => {
    if (cmd.src === "global:main" && cmd.model !== "session") return;
    const v = (msg: string) => void out.push(`I-tenant: ${cmd.name}: ${msg}`);
    // A member when the write commits, or §7.2's residual: a read of O's own rows saw it, the removal came after.
    const member = (user: User, org: Org) => memberOn(x, user, org) || (ch !== null && ch.mem && ch.memTrue);
    if (cmd.src === "org:X") {
      switch (cmd.model) {
        case "member": {
          const before = cmd.create ? cmd.create.org : x.members[cmd.row]!.org;
          const after = cmd.hookOrg ?? (cmd.create ? cmd.create.org : (cmd.setOrg ?? before));
          if (before !== "X" || after !== "X") v(`org:X wrote a member row of ${before} (now ${after})`);
          return;
        }
        case "teamMember":
          if (TEAMS[cmd.create.team] !== "X") v(`org:X wrote a team member row of ${cmd.create.team}, a team of ${TEAMS[cmd.create.team]}`);
          return;
        case "organization":
          if (cmd.row !== "X") v(`org:X wrote organization ${cmd.row}`);
          else if (cmd.field === "stripeCustomerId") v("org:X set organization X's stripeCustomerId (system-only)");
          return;
        case "user":
          if (!o.optIn) v(`org:X wrote ${cmd.row}'s user row without the opt-in`);
          else if (!member(cmd.row, "X")) v(`org:X wrote ${cmd.row}'s user row without ${cmd.row} in X when the write commits`);
          return;
        case "session": {
          const s = x.sessions[cmd.row];
          if (s.org !== "X") v(`org:X wrote a session whose active org is ${s.org}`);
          else if (isSet(cmd.org)) v(`org:X pointed ${cmd.row} at ${cmd.org} (org authority only clears)`);
          return;
        }
      }
    }
    if (cmd.model === "session") {
      const user = OWNER[cmd.row];
      if (cmd.src === "user:U" && user !== "U") return v(`user:U wrote ${user}'s session`);
      const org = activeOf(x, cmd);
      const team = teamAfter(x, cmd);
      if (cmd.team === undefined && team !== null && TEAMS[team] !== org) return v(`${cmd.row}'s active org set to ${org}, ${team} of ${TEAMS[team]} still its active team`);
      if (isSet(cmd.org) && !member(user, cmd.org!)) return v(`${cmd.row}'s active org set to ${cmd.org}, ${user} not a member of ${cmd.org} when the write commits`);
      if (cmd.team !== undefined) {
        if (TEAMS[cmd.team] !== org) return v(`${cmd.row}'s active team set to ${cmd.team}, a team of ${TEAMS[cmd.team]}, not of ${org}`);
        if (!inTeam(x, cmd.team, user)) return v(`${cmd.row}'s active team set to ${cmd.team}, ${user} not in it`);
      }
    } else if (cmd.model === "user" && cmd.row !== "U") v(`user:U wrote ${cmd.row}'s user row`);
  };

  const write = (x: State, cmd: Cmd) => {
    switch (cmd.model) {
      case "member":
        if (cmd.create) x.members[cmd.row] = { ...cmd.create, org: cmd.hookOrg ?? cmd.create.org };
        else if (cmd.hookOrg) x.members[cmd.row]!.org = cmd.hookOrg;
        else if (cmd.setOrg) x.members[cmd.row]!.org = cmd.setOrg;
        return;
      case "teamMember":
        x.teamMembers[cmd.row] = { ...cmd.create };
        return;
      case "organization":
        if (cmd.field === "stripeCustomerId") x.stripe[cmd.row] = `cus_new_${cmd.row}`;
        return;
      case "session":
        x.sessions[cmd.row] = { org: activeOf(x, cmd), team: teamAfter(x, cmd) };
        return;
      case "user":
        return;
    }
  };

  const enabled = (st: State): Step<State>[] => {
    const steps: Step<State>[] = [];
    if (o.removal && !st.removed) steps.push({ name: "remove U from X", fault: true, run: (x) => {
      delete x.members["mX"];
      x.removed = true;
    } });
    // The removal is the fault (an outside event the completion must not add); the mirror catching up is the system's
    // own progress (c5b1's outbox delivers it), so the completion runs it, as every model here runs deliveries. The
    // exploration still takes every order of the two (the seed `mirrorAuthorizes` is caught on remove → check).
    if (JSON.stringify(st.mirror) !== JSON.stringify(mirrorOf(st))) steps.push({ name: "mirror catches up", run: (x) => void (x.mirror = mirrorOf(x)) });
    cmds.forEach((cmd, i) => {
      const cs = st.cmds[i]!;
      if (cs.done) return;
      const need = needs(st, cmd);
      if (need && !cs.checked) {
        steps.push({ name: `check ${cmd.name}`, run: (x) => {
          const mem = seed.mirrorAuthorizes ? x.mirror[need.user].includes(need.org) : memberOn(x, need.user, need.org);
          const team = need.team === undefined || inTeam(x, need.team, need.user);
          x.cmds[i]!.checked = { mem, memTrue: memberOn(x, need.user, need.org), team, org: need.org };
        } });
        return;
      }
      steps.push({ name: `apply ${cmd.name}`, run: (x, out: Violation[], c: Counts) => {
        const ch = x.cmds[i]!.checked;
        // The transaction reads the stored session: an organization other than the one checked is checked again (the
        // router's re-run, whose reads are kept by what they ask).
        if (cmd.model === "session" && ch && ch.org !== activeOf(x, cmd) && !seed.staleTeamCheck) {
          if (activeOf(x, cmd) !== null) return void (x.cmds[i]!.checked = null);
        }
        const ok = decide(x, cmd, ch);
        x.cmds[i]!.done = ok ? "applied" : "refused";
        c[`${ok ? "applied" : "refused"}: ${cmd.name}`] = 1;
        if (!ok) return;
        iTenant(x, cmd, ch, out);
        write(x, cmd);
      } });
    });
    return steps;
  };

  // Every command ends applied or refused: the end check has nothing left to complete.
  const finish = (st0: State): Violation[] => {
    const st = clone(st0);
    for (let i = 0; i < 40; i++) {
      const s = enabled(st).filter((x) => !x.fault);
      if (!s.length) break;
      const out: Violation[] = [];
      s[0]!.run(st, out, {});
      if (out.length) return out;
    }
    return st.cmds.every((c) => c.done) ? [] : ["T-final: a command never ended"];
  };
  return { initial, enabled, finish };
}
