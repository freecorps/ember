/**
 * #235's model jobs (docs/design/auth-commands.md §14), shared by the test files here, each file a CI job's worth
 * (about a minute or less on the dev laptop; vitest runs the files in parallel). Scripts are short on purpose: every
 * fault multiplies the interleavings.
 */
import type { CommandsOptions } from "./commands.ts";
import type { ConflictsOptions } from "./conflicts.ts";
import type { ReferencesOptions } from "./references.ts";
import type { SessionsOptions } from "./sessions.ts";
import type { TenantOptions } from "./tenant.ts";

/** Model C: command delivery, exactly once and in order. */
export const COMMANDS = {
  /** Two commands to one Auth shard; an app-shard crash, an Auth crash, a lost answer, a transient failure. */
  exact: { script: ["A", "A"], batch: 2, sends: 4, crashS: 1, crashAuth: 1, lose: 1, transient: 1 },
  /** The same pair with a bookmark of the app shard and a restore to it anywhere (the restored timeline writes anew). */
  restore: { script: ["A", "A"], batch: 1, sends: 4, restore: true, lose: 1, crashAuth: 1 },
  /** The app's hook throws, up to three times over two commands, next to an Auth crash and a transient failure: `HookFailed`. */
  hook: { script: ["A", "A"], batch: 2, sends: 4, crashAuth: 1, transient: 1, throws: 3 },
  /** The same for one command, with the app shard restored anywhere and a lost answer: the count is the Auth shard's. */
  hookRestore: { script: ["A"], batch: 1, sends: 5, restore: true, lose: 1, throws: 3 },
  /** A command by a directory key (D redirects it to its holder H), then one to A; the crashes and a lost answer. */
  redirect: { script: ["D", "A"], batch: 2, sends: 4, crashS: 1, crashAuth: 1, lose: 1 },
  /** Two keyed commands, redirected, with the app shard's restore anywhere. */
  redirectRestore: { script: ["D", "D"], batch: 1, sends: 4, restore: true, lose: 1 },
  /** A keyed command while its key's binding moves H → G → H (each through pending), a lost answer: `notHeld`. */
  move: { script: ["D"], batch: 1, sends: 5, moves: 2, lose: 1 },
  /**
   * A keyed command, one send in flight, the binding moving twice, the app shard restored anywhere: a stale `notHeld`
   * against D's newer redirect (its compare-and-set), a holder without the bid, D's cache lost to the restore.
   */
  moveRestore: { script: ["D"], batch: 1, sends: 5, moves: 2, restore: true, inflight: 1 },
  /**
   * A keyed command, the binding moving once, the app shard restored anywhere, and two clock ticks: `seen` entries
   * expire after two, every target refuses a command one tick old that it has no entry for (`CommandExpired`).
   */
  expiry: { script: ["D"], batch: 1, sends: 4, moves: 1, restore: true, ticks: 2, inflight: 1 },
} satisfies Record<string, CommandsOptions>;

/** Model U: uniqueness results through the directory. */
export const CONFLICTS = {
  /** One command, alone on its key: tried again after its own crash and abort, it never reports a conflict. */
  alone: { rival: false, tries: 3, crash: 1, abort: 1, checks: 2 },
  /** Two commands for one key on two homes: exactly one holds it, the other reports the conflict. */
  race: { rival: true, tries: 2, crash: 1, abort: 1, checks: 2 },
  /** One command alone, two of its tries at once (a resend while the first delivery prepares): M1's re-check. */
  resend: { rival: false, tries: 3, crash: 1, abort: 1, checks: 2, concurrent: 2 },
} satisfies Record<string, ConflictsOptions>;

/** Model R: a member naming a user another command of the same app shard creates. */
export const REFERENCES = {
  /** The user's home down twice, a call of each timed out, three clock ticks (the wait is one). */
  outage: { ticks: 3, outages: 2, timeouts: 2 },
  /** The app shard restored to a bookmark anywhere, the home down once. */
  restore: { ticks: 3, outages: 1, restore: true },
  /** The member issued before the create, ahead of it in one pair. */
  behind: { ticks: 3, outages: 1, timeouts: 1, restore: true, behind: true },
} satisfies Record<string, ReferencesOptions>;

/** Model E: session events (auth-sharding.md §10.1's R17–R19, D-89) with #396's lineage. */
export const SESSIONS = {
  /** Two users; a lost delivery, a lost inbox entry, a throwing subscriber: the gap timer's resync. */
  gap: { script: ["U+a", "V+b", "U+c"], batch: 2, lose: 1, loseEntry: true, throws: 1 },
  /** One user, a lost entry, two resync requests outstanding: a resync older than an applied event arrives late. */
  resync: { script: ["U+a", "U+b", "U+c"], batch: 2, loseEntry: true, timers: 2 },
  /** The app shard restored to a bookmark anywhere: the audit. */
  appRestore: { script: ["U+a", "U+b", "V+c"], batch: 2, lose: 1, appRestore: true },
  /** A user deleted (`userGone`) around an app-shard restore. */
  gone: { script: ["U+a", "U!"], batch: 1, lose: 1, appRestore: true },
  /** The Auth shard restored to a bookmark anywhere (a newer epoch): the switch resets every user. */
  authRestore: { script: ["U+a", "V+b", "U-a"], batch: 2, lose: 1, authRestore: true },
  /** Both restored, the app shard's after the Auth shard's: the audit of an older epoch resends every user. */
  both: { script: ["V+a", "U+b"], batch: 1, appRestore: true, authRestore: true, appRestoreAfterAuth: true, authBookmarkAtStart: true },
  /** Both restored in either order, anywhere: #396's double-restore residual (the audit's answers erased by the Auth restore). */
  doubleRestore: { script: ["V+a", "U+b"], batch: 1, appRestore: true, authRestore: true },
} satisfies Record<string, SessionsOptions>;

/** Model T: what the Auth shard checks, and against what (one job per group of commands keeps each small). */
export const TENANT = {
  /** Org-tier rows and their fields: X's own, Y's, a reparent, a system-only field, the same from `global:main`. */
  rows: { commands: ["X updates mY", "X moves mX to Y", "X updates mX", "X renames X", "X sets X's stripeCustomerId", "main updates mY", "main sets X's stripeCustomerId"] },
  /** Member and team member creates, and a user row written by org authority without the opt-in (M3). */
  members: { commands: ["X creates member(X, W)", "X updates W", "X creates member(Y, W)", "X adds U to tY"] },
  /** Sessions' active org and team, from the user, from org authority and from `global:main`, against U's removal from X (B1). */
  sessions: { commands: ["U points sU at X/tX", "U points sU at Y", "U points sU at X/tY", "X clears sU", "X clears sW", "X points sU at Y", "main points sW at X", "main points sU at X/tX"], removal: true },
  /** `ember.commands.orgMemberUsers` on: user rows written while a member, against the removal; M3's documented consequence. */
  optIn: { commands: ["X updates U", "X creates member(X, W)", "X updates W"], optIn: true, removal: true },
  /** A session's organization or team set alone (U in X and Y, sU at X/tX), against each other and U's removal from X. */
  teams: { commands: ["U points sU at Y", "U sets sU's team to tX", "main sets sU's team to tX", "X clears sU"], both: true, removal: true },
  /** A `before` hook of the app moves the row the command writes to Y. */
  hooked: { commands: ["X updates mX, moved to Y by a hook", "X creates member(X, W), moved to Y by a hook"] },
} satisfies Record<string, TenantOptions>;
