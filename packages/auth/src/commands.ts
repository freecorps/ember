/**
 * Auth commands, the Auth DO's side (#235, docs/design/auth-commands.md §4.2–§4.4, §5, §6.1–§6.2):
 * `applyCommands(source, batch)` applies an app shard's commands one at a time, in order, each in its own
 * transaction, through Better Auth's adapter with the database hooks (and so the replica journal and the outbox, whose
 * triggers are on the tables). The command's effect and its **seen entry** `(source, id) → result` commit together,
 * so a command sent again (a timeout, a lost answer, a restored app shard) gets its stored result without running
 * again: exactly once by id (§5.1, §5.3).
 *
 * Per command (§4.4):
 * 1. **Prepare**, outside any transaction: `seen` has it → the stored result; past the age cutoff (§5.2) →
 *    `CommandExpired`; what no source may do yet (below) → its permanent result.
 * 2. **Commit**, one transaction: `seen` again (another call carrying the row may have committed meanwhile), the
 *    effect through the adapter, `seen` written.
 * 3. **A transient failure** answers `retry` and ends the batch (the alarm backs the command off). An app's own
 *    `before` hook that threw, or was still running at the command's deadline, is one too, and it is counted here: once
 *    a command failed that way 10 times and for 10 minutes it becomes the permanent `HookFailed`, so a hook that always
 *    throws or hangs does not hold its pair (and, 8 s a try, the DO's gate) until the cutoff. Nothing else counts: a
 *    storage error, `AUTH_BUSY`, a reset of the DO, or the app shard's call failing or timing out never ends a command.
 * 4. **A permanent failure** is written to `seen` in a transaction of its own that checks `seen` first; with nothing
 *    there and the command past the cutoff, it answers `CommandExpired` instead (its own result may have expired), so
 *    a command never reports its own effect as a failure (model C/U seed `failNoRecheck`).
 *
 * The transaction holds the DO's input gate while the hooks run, and the platform resets a DO that holds it for 30 s:
 * each command has a total deadline (`COMMAND_DEADLINE_MS`) on what its hooks wait for, past which it rolls back.
 *
 * At N > 1 Auth shards (§4.2–§4.3) a command reaches the shard its target's tag names, or, by a directory key, the
 * key's directory shard D, which applies it when it holds the key itself and otherwise answers where it goes:
 * - **D** answers `redirect { holder, bid }` from its active entry, cached in `seen` like a result. It resolves the key
 *   again only for the `notHeld` of the very `bid` its cached redirect names (compare-and-set), and at most 8 times
 *   (`KeyUnstable`); a pending entry, or one whose release is still on its way, answers `retry`.
 * - **The holder** applies only while it holds the key under that `bid`, checked in the command's transaction; otherwise
 *   it answers `notHeld`, never cached. So the cache passes a holder only once it can never apply the command.
 * - The effect runs through the adapter's router and its re-runs (`shards/router.ts`): a key it sets is reserved before
 *   the run that commits, a user it names is registered with its home. A write to another shard is refused
 *   (`CommandNotRoutable`): nothing would make it durable with the command. So is an update that gives a row an owner
 *   on another shard: the row would stay on this one.
 * - A key is in conflict only with an **active** entry (`KeyTaken`); a pending one is transient (§6.2). A user its home
 *   has no trace of is waited for, since another command may be creating it: 60 s from `retrySince`, which the app shard
 *   sets by the answer's `unknownUser` once no command of its own creates that user (§4.2).
 * - A user's delete reaches the shards that hold rows naming the user before the answer, best effort (§4.4).
 *
 * `read` answers `ctx.authAdmin`'s reads (§11) by the same authority, public fields only.
 *
 * What a command may do (§7): by its source's authority, system, one organization's or one user's
 * (`command-classes.ts`), checked against stored rows (`command-authority.ts`). Whatever the source, only the models of
 * `COMMAND_MODELS`, so never a row that carries a credential (`account`, `verification`, `passkey`, `apikey`,
 * `ssoProvider`, …), and never a session create, its `token` or its `userId`: `CommandRefused`.
 */
import type { BetterAuthOptions } from "better-auth";
import { isAPIError } from "better-auth/api";
import { getAuthTables, getWithHooks } from "better-auth/db";
import { getCurrentAdapter, getCurrentDBAdapterAsyncLocalStorage, runWithTransaction } from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { endedSessions } from "./active-org.ts";
import { askedOf, checkActive, checkTeam, ownRows, owns, Permanent, READ_OPS, refusal, tenantFields, visible } from "./command-authority.ts";
import { commandAuthority, type CommandAuthority } from "./command-classes.ts";
import { addressWhere, asStored, oneRow, onlyOne } from "./command-members.ts";
import { countSeats, createTeamMember, teamsOf } from "./command-teams.ts";
import { usesNumericIds } from "./ddl.ts";
import { hiddenFieldsOf } from "./hidden.ts";
import type { CapturedHooks, DatabaseHooksEntry } from "./plugin-hooks.ts";
import { TEAM_STAYS } from "./one-member.ts";
import { AUTH_NOT_ROUTABLE, shardOf } from "./routing.ts";
import { dirEntry, holds } from "./shards/directory.ts";
import { unknownUserOf } from "./shards/refs.ts";
import { AUTH_BUSY, KEY_RETRY_MS, KeyTaken } from "./shards/reservations.ts";
import { isTooManyNeeds, LOCAL_MODELS, MIRROR } from "./shards/router.ts";

/** One command as the app shard sends it (the runtime's `AuthCommandSend`). */
export interface AuthCommandIn {
  id: string;
  model: string;
  op: string;
  where: unknown[];
  data: Record<string, unknown>;
  createdAt: number;
  /** Since when it waits for a user its home does not know (§4.2). */
  retrySince?: number;
  /** The directory key it names its row by (N > 1). */
  key?: { kind: string; key: string };
  /** D's redirect: the binding this shard must hold the key under. */
  bid?: string;
  /** The binding the last redirect named, which its holder no longer had. */
  notHeld?: string;
}

/** One command's answer (the runtime's `AuthCommandAnswer`). */
export type AuthCommandOut =
  | { id: string; ok: true; result?: unknown }
  | { id: string; ok: false; error: { code: string; message: string } }
  | { id: string; retry: string; /** The user it names, which its home has no trace of (§4.2). */ unknownUser?: string }
  | { id: string; redirect: { holder: number; bid: string } }
  | { id: string; notHeld: string };

/** One read of `ctx.authAdmin` (§11), as the app shard sends it (`@freecorps/ember-server`'s `AuthReadQuery`). */
export interface AuthReadIn {
  model: string;
  op: "findOne" | "findMany" | "count";
  where: unknown[];
  select?: string[];
  limit?: number;
  offset?: number;
  sortBy?: { field: string; direction: "asc" | "desc" };
}
/** Its answer: the row, the rows or the count; a refusal; or `retry`, when a shard it needs did not answer. */
export type AuthReadOut = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } } | { retry: string };
/** The most rows one `findMany` reads into this object (`@freecorps/ember-server`'s `AUTH_READ_LIMIT_MAX`). */
export const READ_LIMIT_MAX = 1000;

/** `seen` rows are kept 31 days after their last write: PITR's 30 days and a day (§5.2). */
export const SEEN_RETENTION_MS = 31 * 86_400_000;
/** Every target refuses a command older than this that it has no `seen` entry for (§5.2: retention minus 7 days). */
export const COMMAND_CUTOFF_MS = 24 * 86_400_000;
const OPS = new Set(["create", "update", "delete", "deleteMany"]);
/** The most one read answers, as JSON (UTF-8): far below the 32 MiB an RPC carries, which would fail it on every try. */
export const READ_BYTES_MAX = 8 * 1024 * 1024;
/**
 * What a read fails with whenever it runs again: a statement past one of SQLite's limits, or rows larger than an RPC between
 * Auth shards. By message: the code of the first, `SQLITE_ERROR`, is SQLite's for anything else too, which stays a `retry`.
 */
const READ_REFUSED = /too many SQL variables|Expression tree is too large|LIKE or GLOB pattern too complex|string or blob too big|statement too long|limited to 32MiB/;
/**
 * The models a command may write (§7.1, decision 18): an allowlist, so a plugin's table that carries credentials
 * (`account`, `verification`, `twoFactor`, `jwks`, `passkey`, `apikey`, `deviceCode`, one not written yet) is refused
 * without being named here. `@freecorps/ember-server`'s `AuthCommandModelName`, kept local (this package does not depend
 * on the engine): `test/node/command-models.test.ts` holds them equal.
 */
export const COMMAND_MODELS = ["user", "session", "organization", "member", "invitation", "team", "teamMember", "organizationRole", "subscription"] as const;
const COMMAND_MODEL_SET: ReadonlySet<string> = new Set(COMMAND_MODELS);
/** A session's identity: setting one by command would mint a session, which no source may do (§7.3). */
const SESSION_IDENTITY = ["token", "userId"];
const SEEN_PRUNE_BATCH = 100;
/**
 * What one command's hooks may wait for in all (§4.4): below the sender's 10 s, and far below the 30 s after which the
 * platform resets a DO whose transaction still holds the input gate.
 */
export const COMMAND_DEADLINE_MS = 8_000;
/** `HookFailed` (§4.4 step 3): a command whose hook threw or hung this many times, over at least this long. */
export const HOOK_FAILED_TRIES = 10;
export const HOOK_FAILED_MS = 10 * 60_000;
/** §4.3: how many times D resolves a command's key again, each time to another binding, before `KeyUnstable`. */
export const KEY_MOVES_MAX = 8;
/** §4.2: how long a command waits for a user its home does not know, once no command of its app shard creates it. */
export const REFERENCE_WAIT_MS = 60_000;
/** §4.4: what the flushes of one call's user deletes take at most, all together: the app shard waits 10 s for the call. */
export const COMMAND_FLUSH_MS = 2_000;

export const SEEN_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_cmd_seen" ("source" TEXT NOT NULL, "id" TEXT NOT NULL, "result" TEXT NOT NULL, "rr" INTEGER NOT NULL DEFAULT 0, "at" INTEGER NOT NULL, PRIMARY KEY ("source", "id")) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_cmd_seen_at" ON "_ember_auth_cmd_seen" ("at")`,
  // Commands without a result yet whose hook failed: how often, since when, and the last time (for the prune).
  `CREATE TABLE IF NOT EXISTS "_ember_auth_cmd_hook_fails" ("source" TEXT NOT NULL, "id" TEXT NOT NULL, "n" INTEGER NOT NULL, "since" INTEGER NOT NULL, "at" INTEGER NOT NULL, PRIMARY KEY ("source", "id")) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_cmd_hook_fails_at" ON "_ember_auth_cmd_hook_fails" ("at")`,
];

/** What Better Auth's context gives the applier. */
export interface CommandContext {
  adapter: DBAdapter<BetterAuthOptions>;
  options: BetterAuthOptions;
}

export interface CommandApplierDeps {
  sql: SqlStorage;
  context: () => Promise<CommandContext>;
  /** Better Auth's database hooks (`plugin-hooks.ts`), whole once `context()` resolved. */
  hooks: CapturedHooks;
  /** The object's synchronous transaction: a permanent failure's own transaction (§4.4 step 4). */
  transaction: <T>(fn: () => T) => T;
  /** `ember.hiddenUserFields`: with `hidden.ts`'s rule, the fields no result carries (§6.1). */
  hiddenUserFields: readonly string[];
  /** The config's `ember` block: `ember.commands` and the organizations' shard kind (§7.1). */
  ember?: unknown;
  /** N > 1 Auth shards: this one's index and its part in applying a command. */
  shards?: {
    self: number;
    /**
     * Runs `fn`, one command, in the router's and the directory's request scopes, as a command. The users it deleted
     * are then sent to the shards that name them, for at most `flushMs()`; a failed send changes nothing here.
     */
    run<T>(fn: () => Promise<T>, flushMs: () => number): Promise<T>;
    /** Runs a create that keeps its own row id (`ShardHooks.carrying`). */
    carrying<T>(rowId: string, fn: () => Promise<T>): Promise<T>;
    /** Whether this shard is the key's directory shard. */
    isDirOf(kind: string, key: string): Promise<boolean>;
    /** Runs a read in the router's request scope: it reads the shards its `where` names. */
    read<T>(fn: () => Promise<T>): Promise<T>;
    /** The shards, and what a read of `model` may name its own by (`Router.namedBy`). */
    n: number;
    namedBy(model: string): string[];
  };
  now?: () => number;
  /** How the hooks are held to `COMMAND_DEADLINE_MS`: by a timer, or as a test does (`./test-limits.ts`): one of these for each command. */
  bounded?: () => Bounded;
}

/**
 * Test seams (not exported from the package): `afterPrepare` runs between a command's prepare and its commit, so a
 * test can land another call carrying the same command in between (§5.4's two calls in flight); `deadlineMs` replaces
 * `COMMAND_DEADLINE_MS`, `referenceWaitMs` `REFERENCE_WAIT_MS`. `flushing`
 * sees each budget a flush of deletes is given, and `keyRetry` each wait before a key's next try.
 */
export const commandsTest: { afterPrepare?: (source: string, id: string) => Promise<void>; deadlineMs?: number; referenceWaitMs?: number; flushing?: (ms: number) => void; keyRetry?: (ms: number) => void } = {};

type Fields = ReturnType<typeof getAuthTables>[string]["fields"];
type Result = Extract<AuthCommandOut, { ok: boolean }>;
/** What the command does, as two digests: of its content, and of the same without its dates (`printOf`). */
type Print = readonly [exact: string, undated: string];
type Command = AuthCommandIn & { print: Print };
const KEY_REUSED =
  "another command already ran under this id: the same opts.key was given to two different commands, or a job's retry made a different write than its last run did in its place. Nothing was applied by this one. Pass each write a key of its own (a key names one write, with the same content each time)";
/** What `seen` holds: a result, or at D the redirect a command's key resolved to. */
type Stored = Result | Extract<AuthCommandOut, { redirect: unknown }>;
/** Thrown in the command's transaction: this shard does not hold the key the command names (§4.3). */
class KeyElsewhere extends Error {}
type Hook = (...args: unknown[]) => unknown;
type ModelHooks = Partial<Record<string, { before?: Hook; after?: Hook }>>;

/** One try of a command, as its hooks and its adapter see it. */
interface Try {
  /** From the start of the run (the wait for the DO's input gate, or for another shard between runs, is not the hooks'). */
  deadline: number;
  /** The deadline passed while a hook ran: the transaction rolls back, and the hook left behind writes nothing more. */
  dead: boolean;
  /** What a `before` hook threw (its own object, rethrown as is), or the deadline's error while it ran. */
  hookFailure: { error: unknown; by: string } | null;
  /**
   * The adapter failed on its own (no broken constraint, no wrong call): a storage error, or, at N > 1, the router
   * rolling the run back for another shard's answer, which is asked for between two runs. Never the hook's failure.
   */
  storageFailed: boolean;
  bounded: Bounded;
}

/** `run()`, or `late()` when it is not done at `until`. */
type Bounded = <T>(run: () => Promise<T>, until: number, late: () => Error) => Promise<T>;
const byTimer: Bounded = async (run, until, late) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(late()), Math.max(0, until - Date.now()));
  });
  try {
    return await Promise.race([run(), passed]);
  } finally {
    clearTimeout(timer);
  }
};

const newTry = (budget: number, bounded: Bounded): Try => ({ deadline: Date.now() + budget, dead: false, hookFailure: null, storageFailed: false, bounded });

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * `run()`, or a rejection once the try's deadline passed (`run` is started even past it: an `after` hook always runs).
 * The timer is made here, inside the transaction for a `before` hook, so it fires while the input gate is held.
 */
const withinDeadline = (t: Try, by: string, run: () => Promise<unknown>): Promise<unknown> =>
  t.bounded(run, t.deadline, () => new DOMException(`the command's hooks did not finish within its deadline (${by} was running)`, "TimeoutError"));

/** The hooks of `model`, each `before` noting how it fails, all bounded by the try's deadline. */
function watchHooks(entries: readonly DatabaseHooksEntry[], model: string, t: Try): DatabaseHooksEntry[] {
  return entries.flatMap(({ source, hooks }) => {
    const of = (hooks as Record<string, ModelHooks | undefined>)[model];
    if (!of) return [];
    const watched: ModelHooks = {};
    for (const [op, on] of Object.entries(of)) {
      if (!on) continue;
      const { before, after } = on;
      const by = (when: string) => `the ${model} ${op}.${when} database hook of ${source === "user" ? "the app" : source}`;
      watched[op] = {
        ...(before
          ? {
              before: async (...args) => {
                try {
                  return await withinDeadline(t, by("before"), async () => {
                    try {
                      return await before(...args);
                    } catch (error) {
                      if (!t.dead) t.hookFailure = { error, by: by("before") };
                      throw error;
                    }
                  });
                } catch (e) {
                  // Not the hook's own error: the deadline's, a failure of the hook all the same.
                  if (!t.hookFailure) {
                    t.dead = true;
                    t.hookFailure = { error: e, by: by("before") };
                  }
                  throw e;
                }
              },
            }
          : {}),
        // Queued by Better Auth until the commit: it can only delay the answer, so past the deadline it is left running,
        // and nothing it does is the command's failure.
        ...(after ? { after: (...args) => withinDeadline(t, by("after"), async () => after(...args)) } : {}),
      };
    }
    return [{ source, hooks: { [model]: watched } as DatabaseHooksEntry["hooks"] }];
  });
}

/** The transaction's adapter as the effect and the hooks get it: refuses a hook left behind, and notes a storage error. */
function watchAdapter<A extends object>(adapter: A, t: Try): A {
  return new Proxy(adapter, {
    get(target, key, receiver) {
      const f: unknown = Reflect.get(target, key, receiver);
      if (typeof f !== "function") return f;
      return async (...args: unknown[]): Promise<unknown> => {
        if (t.dead) throw new Error("the Auth command that ran this hook passed its deadline and rolled back: nothing more is written for it");
        // A nested transaction's adapter is watched too.
        const cb = args[0];
        const a = key === "transaction" && typeof cb === "function" ? [(trx: object) => (cb as Hook)(watchAdapter(trx, t))] : args;
        try {
          return await (f as Hook).apply(target, a);
        } catch (e) {
          // Better Auth's own complaint about the call (an unknown model or field) is the hook's bug, not the storage's.
          const callers = /constraint failed/.test(messageOf(e)) || e instanceof KeyTaken || (e as { name?: unknown } | null | undefined)?.name === "BetterAuthError";
          if (key !== "transaction" && !callers) t.storageFailed = true;
          throw e;
        }
      };
    },
  });
}

export function createCommandApplier(deps: CommandApplierDeps) {
  const { sql, transaction, shards } = deps;
  const now = deps.now ?? Date.now;
  let ready = false;
  const ensure = () => {
    if (ready) return;
    for (const ddl of SEEN_DDL) sql.exec(ddl);
    ready = true;
  };
  const ended = (org: string) => endedSessions(sql, org);
  const seenGet = (source: string, id: string): { stored: Stored; rr: number; print?: Print } | null => {
    const r = sql.exec(`SELECT "result", "rr" FROM "_ember_auth_cmd_seen" WHERE "source" = ? AND "id" = ?`, source, id).toArray()[0];
    if (!r) return null;
    // (An entry of a version before the prints has none.)
    const { print, ...stored } = JSON.parse(String(r.result)) as Stored & { print?: Print };
    return { stored, rr: Number(r.rr), ...(print ? { print } : {}) };
  };
  /**
   * The command's stored answer, if it still stands: a redirect whose own `bid` comes back as `notHeld` does not (§4.3's
   * compare-and-set), so D resolves the key again. Another command under the same id (§6.3) gets a refusal, which is not
   * stored: the entry stays the first one's. Every check of `seen` goes through this one.
   */
  const answered = (source: string, c: Command): Stored | null => {
    const hit = seenGet(source, c.id);
    if (hit?.print && !hit.print.some((p, i) => p === c.print[i])) return { id: c.id, ok: false, error: { code: "CommandKeyReused", message: KEY_REUSED } };
    const s = hit?.stored;
    return !s || ("redirect" in s && c.notHeld !== undefined && s.redirect.bid === c.notHeld) ? null : s;
  };
  /**
   * The answer, and the end of the command's hook failures, in the caller's transaction, which found no answer that
   * stands (`answered`): it replaces nothing but a redirect that no longer does.
   */
  const seenPut = (source: string, c: Command, r: Stored, rr = 0) => {
    sql.exec(`DELETE FROM "_ember_auth_cmd_hook_fails" WHERE "source" = ? AND "id" = ?`, source, r.id);
    sql.exec(
      `INSERT INTO "_ember_auth_cmd_seen" ("source", "id", "result", "rr", "at") VALUES (?, ?, ?, ?, ?) ON CONFLICT ("source", "id") DO UPDATE SET "result" = excluded."result", "rr" = excluded."rr", "at" = excluded."at"`,
      source, r.id, JSON.stringify({ ...r, print: c.print }), rr, now(),
    );
  };
  /** §5.2: `seen` rows older than the retention, a bounded batch per call (every command's entry lives ≥ 31 days). */
  const prune = () => {
    for (const table of ["_ember_auth_cmd_seen", "_ember_auth_cmd_hook_fails"]) {
      sql.exec(`DELETE FROM "${table}" WHERE rowid IN (SELECT rowid FROM "${table}" WHERE "at" < ? ORDER BY "at" LIMIT ?)`, now() - SEEN_RETENTION_MS, SEEN_PRUNE_BATCH);
    }
  };
  const expired = (c: AuthCommandIn) => now() - c.createdAt > COMMAND_CUTOFF_MS;
  const expiredResult = (c: AuthCommandIn): Stored => ({ id: c.id, ok: false, error: { code: "CommandExpired", message: `the command was issued more than 24 days ago and this Auth shard has no result for it: this delivery applied nothing (an earlier one may have)` } });

  /** §4.4 step 4: a permanent result, in its own transaction, after `seen` again (and the cutoff: §5.2). */
  const permanent = (source: string, c: Command, code: string, message: string): Stored =>
    transaction(() => answered(source, c) ?? fail(source, c, code, message));
  /** In the caller's transaction, which found nothing in `seen`. */
  const fail = (source: string, c: Command, code: string, message: string): Stored => {
    const r: Stored = expired(c) ? expiredResult(c) : { id: c.id, ok: false, error: { code, message } };
    seenPut(source, c, r);
    return r;
  };

  /** The one message of `NotFound`: a row that is not there, one outside the source's authority, or a key no row has. */
  const noRow = (c: AuthCommandIn) => `no ${c.model} row matches the command's where`;

  /**
   * §4.3, D's answer to a command by a key this shard does not hold, in one transaction with its cache: the redirect to
   * the key's holder, `NotFound` when no row has the key, or `retry` while D's entry is about to change (pending, or still
   * the binding the command's last holder gave up: its release is on its way).
   */
  const resolve = (source: string, c: Command): AuthCommandOut =>
    transaction(() => {
      const again = answered(source, c);
      if (again) return again;
      if (expired(c)) return fail(source, c, "CommandExpired", "");
      const { kind, key } = c.key!;
      const e = dirEntry(sql, kind, key);
      if (!e) return fail(source, c, "NotFound", noRow(c));
      // An entry of this shard's own without its binding does not outlive a transaction, unless the key was bound here
      // since the command looked: the next try applies it.
      if (!e.active || e.home === shards!.self || e.bid === c.notHeld) return { id: c.id, retry: `the ${kind} is changing hands` };
      const before = seenGet(source, c.id);
      const rr = before ? before.rr + 1 : 0;
      if (rr > KEY_MOVES_MAX) return fail(source, c, "KeyUnstable", `the ${kind} moved more than ${KEY_MOVES_MAX} times while the command was in flight: nothing was applied`);
      const r: Stored = { id: c.id, redirect: { holder: e.home, bid: e.bid } };
      seenPut(source, c, r, rr);
      return r;
    });

  /**
   * §4.4 step 3: the app's hook threw or hung. Counted in a transaction of its own (the command's rolled back), which
   * reads `seen` first as step 4 does: `HookFailed` never contradicts an effect another call committed. The count is this
   * Auth DO's: a restored app shard sends the command again and goes on from it, a restored Auth DO goes back with `seen`.
   */
  const hookFailed = (source: string, c: Command, by: string, message: string): AuthCommandOut =>
    transaction(() => {
      const again = answered(source, c);
      if (again) return again;
      const at = now();
      const row = sql
        .exec(
          `INSERT INTO "_ember_auth_cmd_hook_fails" ("source", "id", "n", "since", "at") VALUES (?, ?, 1, ?, ?) ON CONFLICT ("source", "id") DO UPDATE SET "n" = "n" + 1, "at" = excluded."at" RETURNING "n", "since"`,
          source, c.id, at, at,
        )
        .toArray()[0]!;
      const n = Number(row.n);
      const forMs = at - Number(row.since);
      if (n >= HOOK_FAILED_TRIES && forMs >= HOOK_FAILED_MS) return fail(source, c, "HookFailed", `${by} failed ${n} times over ${Math.floor(forMs / 60_000)} minutes: ${message}`.slice(0, 1000));
      return { id: c.id, retry: `${by} failed (try ${n}): ${message}`.slice(0, 500) };
    });

  /** What is refused before any read: what no source may do, then what this one may not (§7.1, §7.3). */
  const refusedAtOnce = (options: BetterAuthOptions, source: string, a: CommandAuthority, c: AuthCommandIn): Permanent | null => {
    if (!COMMAND_MODEL_SET.has(c.model)) return new Permanent("CommandRefused", `${c.model} rows are never written by command (only ${COMMAND_MODELS.join(", ")})`);
    if (c.model === "session" && c.op === "create") return new Permanent("CommandRefused", "sessions are never created by command");
    if (c.model === "session" && c.op === "update" && SESSION_IDENTITY.some((f) => c.data[f] !== undefined)) {
      return new Permanent("CommandRefused", "a session's token and userId are never set by command");
    }
    if (c.model === "teamMember" && c.op === "update" && (c.data.teamId !== undefined || c.data.userId !== undefined)) {
      return new Permanent("CommandRefused", "a teamMember row is never moved to another team or user: delete it and create the new one");
    }
    if (c.model === "team" && c.op === "update" && c.data.organizationId !== undefined) {
      return new Permanent("CommandRefused", TEAM_STAYS.message);
    }
    const tables = getAuthTables(options);
    const no = refusal(a, source, c, tables, hiddenFieldsOf(c.model, tables[c.model]?.fields ?? {}, deps.hiddenUserFields));
    if (no) return no;
    if (c.op !== "create" && c.data.id !== undefined) return new Permanent("ValidationError", "a command never changes a row's id");
    if (deps.hooks.missed.length) {
      return new Permanent("CommandUnsupported", `the database hooks of ${deps.hooks.missed.join(", ")} are unknown (a frozen plugin object): a command would skip them`);
    }
    if (c.op === "create" && usesNumericIds(options)) return new Permanent("CommandUnsupported", "a command's create carries the row id it drew: not with integer ids (generateId \"serial\" or useNumberId)");
    return null;
  };

  const fieldsOf = (options: BetterAuthOptions, model: string): Fields => {
    const tables = getAuthTables(options);
    if (!Object.hasOwn(tables, model)) throw new Permanent("ValidationError", `unknown model ${model}`);
    return tables[model]!.fields;
  };
  const fieldOf = (fields: Fields, model: string, name: string): Fields[string] | null => {
    if (name === "id") return null;
    if (!Object.hasOwn(fields, name)) throw new Permanent("ValidationError", `${model} has no field ${name}`);
    return fields[name]!;
  };
  /**
   * One value of a command's JSON as the adapter takes it: a `date` from ms or an ISO string, a user's or an invitation's
   * email in lower case (as Better Auth writes and looks it up). A value the field cannot hold is a permanent `ValidationError`:
   * sent on to SQLite it would throw on every try and hold its pair for ever.
   */
  const valueToDb = (model: string, name: string, field: Fields[string] | null, x: unknown): unknown => {
    if (x === null) return x;
    const bad = () => new Permanent("ValidationError", `${model}.${name} does not hold a ${Array.isArray(x) ? "list" : typeof x}`);
    const type = field ? field.type : "string";
    if (type === "json") return x;
    if (type === "string[]" || type === "number[]") {
      if (!Array.isArray(x) || !x.every((e) => typeof e === type.slice(0, 6))) throw bad();
      return x;
    }
    if (type === "date") {
      const d = typeof x === "number" || typeof x === "string" ? new Date(x) : null;
      if (!d || Number.isNaN(d.getTime())) throw bad();
      return d;
    }
    // An enum field's type is the list of its values.
    if (typeof x !== (type === "number" || type === "boolean" ? type : "string")) throw bad();
    if (Array.isArray(type) && !(type as readonly string[]).includes(x as string)) throw new Permanent("ValidationError", `${model}.${name} is one of ${type.join(", ")}`);
    return (model === "user" || model === "invitation") && name === "email" ? (x as string).toLowerCase() : x;
  };
  const toDb = (options: BetterAuthOptions, model: string, data: Record<string, unknown>): Record<string, unknown> => {
    const fields = fieldsOf(options, model);
    return Object.fromEntries(Object.entries(data).map(([k, x]) => [k, valueToDb(model, k, fieldOf(fields, model, k), x)]));
  };
  /**
   * §6.3: what tells a command sent again, or issued again under its key, from another one under the same id. A command
   * sent again has the first digest whatever the schema became since. One issued again draws its dates again, so the
   * second digest has a date field only as set or null. Neither has the row id a create drew: it comes from the key, and its
   * tag from the number of Auth shards.
   */
  const printOf = async (options: BetterAuthOptions, c: AuthCommandIn): Promise<Print> => {
    const fields = getAuthTables(options)[c.model]?.fields ?? {};
    const digest = async (dates: boolean) => {
      const value = (f: string, x: unknown) => (!dates && x !== null && Object.hasOwn(fields, f) && fields[f]!.type === "date" ? "(date)" : x);
      const content = [
        c.model,
        c.op,
        (c.where as Where[]).map((w) => [w.field, w.operator ?? "eq", w.connector ?? "AND", value(w.field, w.value)]),
        Object.keys(c.data).filter((f) => f !== "id").sort().map((f) => [f, value(f, c.data[f])]),
      ];
      const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(content))));
      return [...bytes.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    return Promise.all([digest(true), digest(false)]);
  };
  const whereToDb = (options: BetterAuthOptions, model: string, where: unknown[]): Where[] => {
    const fields = fieldsOf(options, model);
    return where.map((w) => {
      const c = w as Where;
      const field = fieldOf(fields, model, c.field);
      const one = (x: unknown) => valueToDb(model, c.field, field, x);
      const list = c.operator === "in" || c.operator === "not_in";
      if (list && !Array.isArray(c.value)) throw new Permanent("ValidationError", `${model}.${c.field}: ${c.operator} takes a list`);
      if (model === "invitation" && c.field === "email") return addressWhere(c, one);
      return { ...c, value: (list ? (c.value as unknown[]).map(one) : one(c.value)) as Where["value"] };
    });
  };
  /** §6.1: the row after the command, its public fields the source may see (`visible`, and those it set), as JSON (dates as ms). */
  const publicRow = (options: BetterAuthOptions, a: CommandAuthority, c: AuthCommandIn, row: object): Record<string, unknown> => {
    const hidden = hiddenFieldsOf(c.model, fieldsOf(options, c.model), deps.hiddenUserFields);
    const sees = visible(a, c.model);
    const shown = Object.entries(row).filter(([k, x]) => !hidden.has(k) && x !== undefined && (!sees || sees.includes(k) || Object.hasOwn(c.data, k)));
    return Object.fromEntries(shown.map(([k, x]: [string, unknown]) => [k, x instanceof Date ? x.getTime() : x]));
  };

  /**
   * `write()`, at one Auth DO, where a user a row names is a foreign key and SQLite does not say which one broke: when no
   * row has the user, `USER_NOT_FOUND`, as at N > 1. (No wait for it there: one pair, so an earlier create is applied.)
   */
  const userKnown = async <T>(ctx: CommandContext, db: Pick<DBAdapter<BetterAuthOptions>, "findOne">, c: AuthCommandIn, t: Try, write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (e) {
      if (shards || t.hookFailure || !/FOREIGN KEY constraint failed/.test(messageOf(e))) throw e;
      const tables = getAuthTables(ctx.options);
      for (const [name, f] of Object.entries(fieldsOf(ctx.options, c.model))) {
        const id = c.data[name];
        if (f.references?.model !== tables.user!.modelName || typeof id !== "string") continue;
        if (!(await db.findOne({ model: "user", where: [{ field: "id", value: id }] }))) throw new Permanent("USER_NOT_FOUND", "User not found");
      }
      throw e;
    }
  };

  /**
   * The effect, inside the command's transaction (§4.4 step 2). Throws `Permanent` for a result that is a failure,
   * which rolls back whatever a hook wrote. A `before` hook that returns `false` cancels a write and Better Auth
   * answers `null`, as for a row that is not there: the row is read first, so the two get their own codes. The source's
   * authority is checked before any hook runs, so a hook never sees another tenant's row on its behalf (§7.2).
   */
  const effect = async (ctx: CommandContext, a: CommandAuthority, c: AuthCommandIn, t: Try): Promise<unknown> => {
    const hooks = getWithHooks(ctx.adapter, { options: ctx.options, hooks: watchHooks(deps.hooks.hooks(), c.model, t) });
    const db = await getCurrentAdapter(ctx.adapter);
    const model = c.model as Parameters<typeof hooks.createWithHooks>[1];
    const refusedBy = (hook: string) => new Permanent("CommandRefused", `a ${c.model} ${hook}.before database hook refused the write`);
    /** The written row, still the tenant's the checks saw (`before`), whatever the hooks made of the data. */
    const written = (before: object, after: object) => {
      const moved = tenantFields(a, c).find((f) => ((before as Record<string, unknown>)[f] ?? null) !== ((after as Record<string, unknown>)[f] ?? null));
      if (moved !== undefined) throw new Permanent("CommandRefused", `a ${c.model} ${c.op}.before database hook changed ${moved}: a command's row keeps the tenant it was checked for`);
      return publicRow(ctx.options, a, c, after);
    };
    if (c.op === "create") {
      const data = toDb(ctx.options, c.model, c.data);
      await checkTeam(a, db, c);
      const created: object | null = await userKnown(ctx, db, c, t, () =>
        hooks.createWithHooks(data, model, {
          // After the hooks, which may change the row: what the table must not hold twice is looked up on what is written.
          fn: async (d) => {
            const next = asStored(c.model, d as Record<string, unknown>);
            if (c.model === "teamMember") return createTeamMember(db, next);
            await onlyOne(db, c.model, next, now());
            return db.create({ model: c.model, data: next, forceAllowId: true });
          },
        }),
      );
      if (!created) throw refusedBy("create");
      return written(data, created);
    }
    const asked = askedOf(a, c, whereToDb(ctx.options, c.model, c.where));
    const own = await ownRows(a, db, c, asked, ended);
    // The command's clauses first: at N > 1 the router routes by the placement field, or else by the id, and by the first
    // clause on that field, which is then the command's own: this shard's.
    const where = own && [...asked, ...own];
    if (c.op === "deleteMany") {
      if (!where) return { count: 0 };
      const teams = c.model === "teamMember" ? await teamsOf(db, where) : [];
      const count: unknown = await hooks.deleteManyWithHooks(where, model);
      if (count === null) throw refusedBy("delete");
      await countSeats(db, teams);
      return { count: typeof count === "number" ? count : 0 };
    }
    const row = where && (await oneRow<{ id: string } & Record<string, unknown>>(db, { model: c.model, where }, now()));
    if (!row || !(await owns(a, db, c.model, row))) throw new Permanent("NotFound", noRow(c));
    // One row, by its id: a `where` that matches several names the one read here (`oneRow`).
    const byId: Where[] = [{ field: "id", value: row.id }];
    if (c.op === "update") {
      const set = toDb(ctx.options, c.model, c.data);
      const data = c.model === "session" ? await checkActive(a, db, row, set) : set;
      const updated: object | null = await userKnown(ctx, db, c, t, () =>
        hooks.updateWithHooks(data, byId, model, {
          fn: async (d) => {
            const update = asStored(c.model, d as Record<string, unknown>);
            await onlyOne(db, c.model, { ...row, ...update }, now(), row);
            return db.update({ model: c.model, where: byId, update });
          },
        }),
      );
      if (!updated) throw refusedBy("update");
      return written({ ...row, ...data }, updated);
    }
    await hooks.deleteWithHooks(byId, model);
    if (await db.findOne({ model: c.model, where: byId })) throw refusedBy("delete");
    if (c.model === "teamMember") await countSeats(db, [row.teamId]);
    return undefined;
  };

  /** A failure's code and whether it is permanent (§4.4 steps 3, 4). Unknown errors are transient: retried, reported. */
  const classify = (c: AuthCommandIn, e: unknown, t: Try): { permanent: true; code: string; message: string } | { permanent: false; message: string; hook?: string; unknownUser?: string } => {
    if (e instanceof Permanent) return { permanent: true, code: e.code, message: e.message };
    const message = messageOf(e);
    // The router's refusal, whatever ran into it (N > 1): what no shard answers (a write to another shard, a read by no
    // owner) is refused for good. Another shard that did not answer is retried like any failure, and is never a hook's
    // (`storageFailed`).
    if ((e as { name?: unknown } | null | undefined)?.name === AUTH_NOT_ROUTABLE) return { permanent: true, code: "CommandNotRoutable", message };
    // §4.2: another command may still be creating the user.
    const unknownUser = unknownUserOf(e);
    if (unknownUser !== undefined && (c.retrySince === undefined || now() - c.retrySince < (commandsTest.referenceWaitMs ?? REFERENCE_WAIT_MS))) return { permanent: false, message: "the user it names does not exist (yet)", unknownUser };
    // A command alone needs at most four answers of other shards (a user's four directory keys): the rest are its hooks',
    // and they ask for as many on every try.
    if (isTooManyNeeds(e)) return { permanent: false, message: "the command and its hooks need more than 8 answers of other Auth shards (each row read there, key reserved or user registered is one)", hook: t.hookFailure?.by ?? "a database hook" };
    // An endpoint-style error a database hook threw: its 4xx is the app's answer, a 5xx is a failure to retry.
    if (isAPIError(e) && !((e as { statusCode?: number }).statusCode! >= 500)) {
      const body = (e as { body?: { code?: unknown; message?: unknown } }).body;
      // Its table's own refusal, of what a hook of the app wrote (#605): the code of the same thing asked by the command.
      if (body?.code === TEAM_STAYS.code) return { permanent: true, code: "CommandRefused", message: TEAM_STAYS.message };
      return { permanent: true, code: typeof body?.code === "string" ? body.code : "CommandRefused", message: typeof body?.message === "string" ? body.message : message };
    }
    // What a hook threw, a constraint its own write broke or its own fetch's timeout included, or the deadline it ran
    // into: the hook's failure, never the command's `Conflict`. Not counted when it only passes on what no hook can help
    // (§4.4 step 3).
    if (t.hookFailure) {
      const busy = isAPIError(e) && (e as { body?: { code?: unknown } }).body?.code === AUTH_BUSY;
      return { permanent: false, message, ...(busy || t.storageFailed ? {} : { hook: t.hookFailure.by }) };
    }
    if (e instanceof KeyTaken) return { permanent: true, code: e.kind === "email" ? "USER_ALREADY_EXISTS" : e.kind === "slug" ? "ORGANIZATION_ALREADY_EXISTS" : "Conflict", message: `a row with this ${e.kind} already exists` };
    const unique = /UNIQUE constraint failed: ([\w."]+)/.exec(message);
    if (unique) {
      const col = unique[1]!;
      const code = c.model === "user" && /\bemail"?$/.test(col) ? "USER_ALREADY_EXISTS" : c.model === "organization" && /\bslug"?$/.test(col) ? "ORGANIZATION_ALREADY_EXISTS" : "Conflict";
      return { permanent: true, code, message: `a row with this ${col} already exists` };
    }
    if (/(NOT NULL|CHECK|FOREIGN KEY) constraint failed/.test(message)) return { permanent: true, code: "ValidationError", message };
    return { permanent: false, message };
  };

  const checkBatch = (batch: unknown): AuthCommandIn[] => {
    if (!Array.isArray(batch)) throw new Error("applyCommands: the batch is not an array");
    return batch.map((x: unknown, i) => {
      const c = x as Partial<AuthCommandIn> | null;
      const ok =
        !!c &&
        typeof c.id === "string" &&
        c.id.length > 0 &&
        c.id.length <= 64 &&
        typeof c.model === "string" &&
        typeof c.op === "string" &&
        OPS.has(c.op) &&
        Array.isArray(c.where) &&
        !!c.data &&
        typeof c.data === "object" &&
        typeof c.createdAt === "number" &&
        Number.isFinite(c.createdAt) &&
        (c.key === undefined || (!!c.key && typeof c.key.kind === "string" && typeof c.key.key === "string")) &&
        (c.bid === undefined || (typeof c.bid === "string" && c.key !== undefined)) &&
        (c.notHeld === undefined || (typeof c.notHeld === "string" && c.key !== undefined));
      if (!ok) throw new Error(`applyCommands: command ${i} is malformed`);
      return c as AuthCommandIn;
    });
  };

  /** One command (§4.4). `flush`: what is left of the call's `COMMAND_FLUSH_MS`. */
  const applyOne = async (ctx: CommandContext, source: string, a: CommandAuthority, c: Command, flush: { left: number }): Promise<AuthCommandOut> => {
    // 1. Prepare.
    const hit = answered(source, c);
    if (hit) return hit;
    if (expired(c)) return permanent(source, c, "CommandExpired", "");
    const refused = refusedAtOnce(ctx.options, source, a, c);
    if (refused) return permanent(source, c, refused.code, refused.message);
    // By a directory key: here only if this shard holds it (under the binding a redirect named).
    const byKey = shards && c.key ? { ...c.key, bid: c.bid } : null;
    const elsewhere = () => byKey !== null && !holds(sql, byKey.kind, byKey.key, byKey.bid);
    if (byKey && byKey.bid === undefined) {
      // A field this Auth DO does not have (its plugin is not installed) is the error it is at N = 1, not a key no row has.
      try {
        whereToDb(ctx.options, c.model, c.where);
      } catch (e) {
        if (e instanceof Permanent) return permanent(source, c, e.code, e.message);
        throw e;
      }
      if (!(await shards!.isDirOf(byKey.kind, byKey.key))) return permanent(source, c, "CommandNotRoutable", `Auth shard ${shards!.self} is not the directory shard of this ${byKey.kind}`);
      if (elsewhere()) return resolve(source, c);
    }
    await commandsTest.afterPrepare?.(source, c.id);
    // 2. Commit: `seen` again, the effect, `seen` written, in one transaction. At N > 1 the transaction may roll back and
    // run again (a key to reserve, a user to register): a run starts with what the others left of the hooks' time, and
    // nothing of a run before it counts, nor writes.
    const bounded = deps.bounded?.() ?? byTimer;
    let left = commandsTest.deadlineMs ?? COMMAND_DEADLINE_MS;
    let t = newTry(left, bounded);
    const committed = async (): Promise<Stored> => {
      t.dead = true;
      const run = (t = newTry(left, bounded));
      try {
        const again = answered(source, c);
        if (again) return again;
        if (elsewhere()) throw new KeyElsewhere();
        const als = await getCurrentDBAdapterAsyncLocalStorage();
        const store = als.getStore();
        const result = await (store ? als.run({ ...store, adapter: watchAdapter(store.adapter, run) }, () => effect(ctx, a, c, run)) : effect(ctx, a, c, run));
        const stored: Stored = result === undefined ? { id: c.id, ok: true } : { id: c.id, ok: true, result };
        seenPut(source, c, stored);
        return stored;
      } finally {
        left = Math.max(0, run.deadline - Date.now());
      }
    };
    // An `after` hook runs once the command is committed: its failure is logged, never the command's result.
    const onAfterCommitHookError = (e: unknown) => console.error(`ember: auth command ${c.id} (${c.model}.${c.op}): an after hook failed`, e);
    const commit = () => runWithTransaction(ctx.adapter, committed, { onAfterCommitHookError });
    const begun = Date.now();
    const inShards = async (s: NonNullable<typeof shards>): Promise<Stored> => {
      let done = 0;
      const run = async () => {
        const r = await (c.op === "create" && typeof c.data.id === "string" ? s.carrying(c.data.id, commit) : commit());
        done = Date.now();
        return r;
      };
      const r = await s.run(run, () => {
        const ms = Math.min(flush.left, begun + COMMAND_DEADLINE_MS - Date.now());
        commandsTest.flushing?.(ms);
        return ms;
      });
      flush.left -= Date.now() - done;
      return r;
    };
    const apply = async (s: NonNullable<typeof shards>): Promise<Stored> => {
      for (let i = 0; ; i++) {
        try {
          return await inShards(s);
        } catch (e) {
          // §6.2: this shard is the key's D, and its entry names another home, which may have given the key up a moment
          // ago. The end of that try asked the holder: again, as a reserve sent to another D is, before it is a conflict.
          if (!(e instanceof KeyTaken && e.untried) || i >= KEY_RETRY_MS.length) throw e;
          const ms = KEY_RETRY_MS[i]!;
          commandsTest.keyRetry?.(ms);
          await new Promise((go) => setTimeout(go, ms));
        }
      }
    };
    try {
      return await (shards ? apply(shards) : commit());
    } catch (e) {
      // Another call committed the command meanwhile: its stored result.
      const after = answered(source, c);
      if (after) return after;
      if (e instanceof KeyElsewhere) return c.bid !== undefined ? { id: c.id, notHeld: c.bid } : resolve(source, c);
      const k = classify(c, e, t);
      // 4. Permanent: written after `seen` again, in its own transaction.
      if (k.permanent) return permanent(source, c, k.code, k.message.slice(0, 1000));
      // 3. Transient: `retry`, unless a hook failed once too often.
      return k.hook ? hookFailed(source, c, k.hook, k.message) : { id: c.id, retry: k.message.slice(0, 500), ...(k.unknownUser === undefined ? {} : { unknownUser: k.unknownUser }) };
    }
  };

  /** §11: one read, by its source's authority: the same rows and the same fields as its commands (`command-authority.ts`). */
  const read = async (ctx: CommandContext, source: string, q: AuthReadIn): Promise<unknown> => {
    const a = commandAuthority(deps.ember, source, usesNumericIds(ctx.options));
    const names = [...(q.select ?? []), ...(q.sortBy ? [q.sortBy.field] : [])];
    const c: AuthCommandIn = { id: "", model: q.model, op: q.op, where: q.where, data: {}, createdAt: 0 };
    const tables = getAuthTables(ctx.options);
    const hidden = hiddenFieldsOf(q.model, tables[q.model]?.fields ?? {}, deps.hiddenUserFields);
    const no = refusal(a, source, { ...c, names }, tables, hidden);
    if (no) throw no;
    const fields = fieldsOf(ctx.options, q.model);
    for (const f of names) fieldOf(fields, q.model, f);
    const asked = whereToDb(ctx.options, q.model, q.where);
    // These rows are each shard's own, and the router answers them from the shard it runs on: only an id says which.
    if (shards && LOCAL_MODELS.has(q.model) && !asked.some((w) => w.field === "id" && (w.operator ?? "eq") === "eq" && w.connector !== "OR" && shardOf(w.value, shards.n) === shards.self)) {
      throw new Permanent("CommandNotRoutable", `with more than one Auth shard a ${q.model} row is named by its id`);
    }
    const db = ctx.adapter;
    const own = await ownRows(a, db, c, asked, ended);
    const none = q.op === "count" ? 0 : q.op === "findMany" ? [] : null;
    if (!own) return none;
    // The source's clause first: the router goes by the first clause on a field, and this one always names the shard.
    const where = [...own, ...asked];
    // `owns` says whose a row is where no column does, and `ownRows` then let through one row, or one team's: the first tells for all.
    if (q.op === "count" && a.as !== "org") return db.count({ model: q.model, where });
    // Only the columns asked for, and those `owns` and `oneRow` read. The factory transforms a findMany's rows without knowing which
    // were read, so not where the app's own `transform.output` would get a value that was not.
    const cols = q.select && [...new Set([...q.select, "id", ...(q.model === "teamMember" ? ["teamId"] : q.model === "invitation" ? ["status", "expiresAt"] : [])])];
    const select = cols && !Object.entries(fields).some(([f, x]) => x.transform?.output && !cols.includes(f)) ? { select: cols } : {};
    const first = q.op === "findMany" ? null : await oneRow<Record<string, unknown>>(db, { model: q.model, where, ...(q.op === "findOne" ? select : {}) }, now());
    if (q.op === "findOne") return first && (await owns(a, db, q.model, first)) ? fits(q, [pick(publicRow(ctx.options, a, c, first), q.select)])[0] : none;
    if (q.op === "count") return first && (await owns(a, db, q.model, first)) ? db.count({ model: q.model, where }) : none;
    const rows = await db.findMany<Record<string, unknown>>({ model: q.model, where, limit: q.limit!, ...select, ...(q.offset ? { offset: q.offset } : {}), ...(q.sortBy ? { sortBy: q.sortBy } : {}) });
    if (rows[0] && !(await owns(a, db, q.model, rows[0]))) return none;
    return fits(q, rows.map((r) => pick(publicRow(ctx.options, a, c, r), q.select)));
  };
  const fits = <R extends object>(q: AuthReadIn, rows: R[]): R[] => {
    let bytes = 0;
    for (const r of rows) {
      bytes += new TextEncoder().encode(JSON.stringify(r)).byteLength;
      if (bytes > READ_BYTES_MAX) throw new Permanent("ValidationError", tooBig(q));
    }
    return rows;
  };
  const tooBig = (q: AuthReadIn) => `this ${q.model} ${q.op} answers more than ${READ_BYTES_MAX / 1024 / 1024} MiB: select fewer fields${q.op === "findMany" ? ", or page with a lower limit" : ""}`;
  const pick = (row: Record<string, unknown>, select: readonly string[] | undefined) => (select ? Object.fromEntries(select.filter((f) => Object.hasOwn(row, f)).map((f) => [f, row[f]])) : row);

  return {
    /** `ctx.authAdmin`'s reads (§11). */
    async read(source: string, query: unknown): Promise<AuthReadOut> {
      const q = query as Partial<AuthReadIn> | null;
      const ok = typeof source === "string" && !!source && !!q && typeof q.model === "string" && READ_OPS.has(q.op as string) && Array.isArray(q.where) && (q.op !== "findMany" || (Number.isInteger(q.limit) && q.limit! >= 1 && q.limit! <= READ_LIMIT_MAX));
      if (!ok) throw new Error("readRows: malformed read");
      const ctx = await deps.context();
      const run = () => read(ctx, source, q as AuthReadIn);
      try {
        return { ok: true, value: await (shards ? shards.read(run) : run()) };
      } catch (e) {
        if (e instanceof Permanent) return { ok: false, error: { code: e.code, message: e.message } };
        const message = messageOf(e);
        if ((e as { name?: unknown } | null | undefined)?.name === AUTH_NOT_ROUTABLE) {
          const model = q!.model!;
          const hidden = hiddenFieldsOf(model, getAuthTables(ctx.options)[model]?.fields ?? {}, deps.hiddenUserFields);
          const by = shards!.namedBy(model).filter((k) => !k.split(" + ").some((f) => hidden.has(f)));
          // Named by its user already: the copy that answers it does not compare as the other clause asks.
          const mirror = MIRROR.has(model) && (q!.where as Where[]).some((w) => w.field === "userId" && (w.operator ?? "eq") === "eq" && w.connector !== "OR");
          const why = mirror
            ? `with more than one Auth shard a ${model} ${q!.op} by userId takes only eq, ne, in and not_in beside it, joined by AND: for another clause add ${by.filter((f) => f !== "userId").join(" or ")}`
            : `with more than one Auth shard this ${model} ${q!.op} names no shard: name it by ${by.join(", or by ")}`;
          return { ok: false, error: { code: "CommandNotRoutable", message: `${why} (docs/design/auth-commands.md §11)` } };
        }
        // The same on every try, so never `retry`.
        if (READ_REFUSED.test(message)) return { ok: false, error: { code: "ValidationError", message: message.includes("32MiB") ? tooBig(q as AuthReadIn) : `the database refuses this read: ${message.slice(0, 500)}` } };
        return { retry: message.slice(0, 500) };
      }
    },
    async apply(source: string, batch: unknown): Promise<AuthCommandOut[]> {
      if (typeof source !== "string" || !source) throw new Error("applyCommands: no source");
      const commands = checkBatch(batch);
      ensure();
      prune();
      const out: AuthCommandOut[] = [];
      const ctx = await deps.context();
      const authority = commandAuthority(deps.ember, source, usesNumericIds(ctx.options));
      const flush = { left: COMMAND_FLUSH_MS };
      for (const x of commands) {
        const c: Command = { ...x, print: await printOf(ctx.options, x) };
        const answer = await applyOne(ctx, source, authority, c, flush);
        out.push(answer);
        // The batch ends at the first `retry`: the pair is a FIFO.
        if ("retry" in answer) break;
      }
      return out;
    },
  };
}
