/**
 * #235's model jobs (docs/design/auth-commands.md §14), shared by the test files here, each file a CI job's worth
 * (about a minute or less on the dev laptop; vitest runs the files in parallel). Scripts are short on purpose: every
 * fault multiplies the interleavings.
 */
import type { CommandsOptions } from "./commands.ts";
import type { ConflictsOptions } from "./conflicts.ts";
import type { SessionsOptions } from "./sessions.ts";

/** Model C: command delivery, exactly once and in order. */
export const COMMANDS = {
  /** Two commands to one Auth shard; an app-shard crash, an Auth crash, a lost answer, a transient failure. */
  exact: { script: ["A", "A"], batch: 2, sends: 4, crashS: 1, crashAuth: 1, lose: 1, transient: 1 },
  /** The same pair with a bookmark of the app shard and a restore to it anywhere (the restored timeline writes anew). */
  restore: { script: ["A", "A"], batch: 1, sends: 4, restore: true, lose: 1, crashAuth: 1 },
  /** A command by a directory key (D redirects it to its holder H), then one to A; the crashes and a lost answer. */
  redirect: { script: ["D", "A"], batch: 2, sends: 4, crashS: 1, crashAuth: 1, lose: 1 },
  /** Two keyed commands, redirected, with the app shard's restore anywhere. */
  redirectRestore: { script: ["D", "D"], batch: 1, sends: 4, restore: true, lose: 1 },
} satisfies Record<string, CommandsOptions>;

/** Model U: uniqueness results through the directory. */
export const CONFLICTS = {
  /** One command, alone on its key: tried again after its own crash and abort, it never reports a conflict. */
  alone: { rival: false, tries: 3, crash: 1, abort: 1, checks: 2 },
  /** Two commands for one key on two homes: exactly one holds it, the other reports the conflict. */
  race: { rival: true, tries: 2, crash: 1, abort: 1, checks: 2 },
} satisfies Record<string, ConflictsOptions>;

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
