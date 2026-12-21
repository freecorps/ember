/**
 * Auth commands, the Auth DO's side (#235, docs/design/auth-commands.md §4.4, §5, §6.1; slice 1, one Auth DO):
 * `applyCommands(source, batch)` applies an app shard's commands one at a time, in order, each in its own
 * transaction, through Better Auth's adapter with the database hooks (and so the replica journal and the outbox, whose
 * triggers are on the tables). The command's effect and its **seen entry** `(source, id) → result` commit together,
 * so a command sent again (a timeout, a lost answer, a restored app shard) gets its stored result without running
 * again: exactly once by id (§5.1, §5.3).
 *
 * Per command (§4.4):
 * 1. **Prepare**, outside any transaction: `seen` has it → the stored result; past the age cutoff (§5.2) →
 *    `CommandExpired`; what this slice refuses (below) → its permanent result.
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
 * What slice 1 accepts, until slice 3's tenant checks (§7): commands from `global:main` (a system source, §7.1) on
 * the models of `COMMAND_MODELS`, so never a row that carries a credential (`account`, `verification`, `passkey`,
 * `apikey`, …), a session create (or its `token` or `userId` set), or a session's active org or team set to a value
 * (`set-active`'s checks land with slice 3); everything else answers `CommandRefused`.
 * At N > 1 Auth shards a command answers `CommandNotRoutable` until slice 2 (§15 row 2).
 */
import type { BetterAuthOptions } from "better-auth";
import { isAPIError } from "better-auth/api";
import { getAuthTables, getWithHooks } from "better-auth/db";
import { getCurrentAdapter, getCurrentDBAdapterAsyncLocalStorage, runWithTransaction } from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { hiddenFieldsOf } from "./hidden.ts";
import type { CapturedHooks, DatabaseHooksEntry } from "./plugin-hooks.ts";
import { AUTH_BUSY } from "./shards/reservations.ts";

/** One command as the app shard sends it (the runtime's `AuthCommandSend`). */
export interface AuthCommandIn {
  id: string;
  model: string;
  op: string;
  where: unknown[];
  data: Record<string, unknown>;
  createdAt: number;
  retrySince?: number;
}

/** One command's answer (the runtime's `AuthCommandAnswer`). */
export type AuthCommandOut =
  | { id: string; ok: true; result?: unknown }
  | { id: string; ok: false; error: { code: string; message: string } }
  | { id: string; retry: string };

/** `seen` rows are kept 31 days after their last write: PITR's 30 days and a day (§5.2). */
export const SEEN_RETENTION_MS = 31 * 86_400_000;
/** Every target refuses a command older than this that it has no `seen` entry for (§5.2: retention minus 7 days). */
export const COMMAND_CUTOFF_MS = 24 * 86_400_000;
/** The system source of slice 1 (§7.1: `global:main` is always a system source). */
const SYSTEM_SOURCE = "global:main";
const OPS = new Set(["create", "update", "delete", "deleteMany"]);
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

export const SEEN_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_cmd_seen" ("source" TEXT NOT NULL, "id" TEXT NOT NULL, "result" TEXT NOT NULL, "rr" INTEGER NOT NULL DEFAULT 0, "at" INTEGER NOT NULL, PRIMARY KEY ("source", "id")) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_cmd_seen_at" ON "_ember_auth_cmd_seen" ("at")`,
  // Commands without a result yet whose hook failed: how often, since when, and the last time (for the prune).
  `CREATE TABLE IF NOT EXISTS "_ember_auth_cmd_hook_fails" ("source" TEXT NOT NULL, "id" TEXT NOT NULL, "n" INTEGER NOT NULL, "since" INTEGER NOT NULL, "at" INTEGER NOT NULL, PRIMARY KEY ("source", "id")) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_cmd_hook_fails_at" ON "_ember_auth_cmd_hook_fails" ("at")`,
];

/** A permanent result (§4.4 step 4): written to `seen`, the batch goes on. */
class Permanent extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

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
  /** `ctx.storage.transactionSync`: a permanent failure's own transaction (§4.4 step 4). */
  transactionSync: <T>(fn: () => T) => T;
  /** `ember.hiddenUserFields`: with `hidden.ts`'s rule, the fields no result carries (§6.1). */
  hiddenUserFields: readonly string[];
  /** At N > 1 Auth shards: not in slice 1 (§15 row 2). */
  sharded: boolean;
  now?: () => number;
}

/**
 * Test seams (not exported from the package): `afterPrepare` runs between a command's prepare and its commit, so a
 * test can land another call carrying the same command in between (§5.4's two calls in flight); `deadlineMs` replaces
 * `COMMAND_DEADLINE_MS`.
 */
export const commandsTest: { afterPrepare?: (source: string, id: string) => Promise<void>; deadlineMs?: number } = {};

type Fields = ReturnType<typeof getAuthTables>[string]["fields"];
type Stored = AuthCommandOut & { ok: boolean };
type Hook = (...args: unknown[]) => unknown;
type ModelHooks = Partial<Record<string, { before?: Hook; after?: Hook }>>;

/** One try of a command, as its hooks and its adapter see it. */
interface Try {
  /** Set as the transaction starts (the wait for the DO's input gate is not the command's). */
  deadline: number;
  /** The deadline passed while a hook ran: the transaction rolls back, and the hook left behind writes nothing more. */
  dead: boolean;
  /** What a `before` hook threw (its own object, rethrown as is), or the deadline's error while it ran. */
  hookFailure: { error: unknown; by: string } | null;
  /** The adapter failed on its own (no broken constraint, no wrong call): a storage error, whoever reports it. */
  storageFailed: boolean;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * `run()`, or a rejection once the try's deadline passed (`run` is started even past it: an `after` hook always runs).
 * The timer is made here, inside the transaction for a `before` hook, so it fires while the input gate is held.
 */
async function withinDeadline(t: Try, by: string, run: () => Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException(`the command's hooks did not finish within its deadline (${by} was running)`, "TimeoutError")), Math.max(0, t.deadline - Date.now()));
  });
  try {
    return await Promise.race([run(), late]);
  } finally {
    clearTimeout(timer);
  }
}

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
          const callers = /constraint failed/.test(messageOf(e)) || (e as { name?: unknown } | null | undefined)?.name === "BetterAuthError";
          if (key !== "transaction" && !callers) t.storageFailed = true;
          throw e;
        }
      };
    },
  });
}

export function createCommandApplier(deps: CommandApplierDeps) {
  const { sql, transactionSync } = deps;
  const now = deps.now ?? Date.now;
  let ready = false;
  const ensure = () => {
    if (ready) return;
    for (const ddl of SEEN_DDL) sql.exec(ddl);
    ready = true;
  };
  const seenGet = (source: string, id: string): Stored | null => {
    const r = sql.exec(`SELECT "result" FROM "_ember_auth_cmd_seen" WHERE "source" = ? AND "id" = ?`, source, id).toArray()[0];
    return r ? (JSON.parse(String(r.result)) as Stored) : null;
  };
  /** The result, and the end of the command's hook failures, in the caller's transaction. */
  const seenPut = (source: string, r: Stored) => {
    sql.exec(`DELETE FROM "_ember_auth_cmd_hook_fails" WHERE "source" = ? AND "id" = ?`, source, r.id);
    sql.exec(`INSERT INTO "_ember_auth_cmd_seen" ("source", "id", "result", "rr", "at") VALUES (?, ?, ?, 0, ?)`, source, r.id, JSON.stringify(r), now());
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
  const permanent = (source: string, c: AuthCommandIn, code: string, message: string): Stored =>
    transactionSync(() => seenGet(source, c.id) ?? fail(source, c, code, message));
  /** In the caller's transaction, which found nothing in `seen`. */
  const fail = (source: string, c: AuthCommandIn, code: string, message: string): Stored => {
    const r: Stored = expired(c) ? expiredResult(c) : { id: c.id, ok: false, error: { code, message } };
    seenPut(source, r);
    return r;
  };

  /**
   * §4.4 step 3: the app's hook threw or hung. Counted in a transaction of its own (the command's rolled back), which
   * reads `seen` first as step 4 does: `HookFailed` never contradicts an effect another call committed. The count is this
   * Auth DO's: a restored app shard sends the command again and goes on from it, a restored Auth DO goes back with `seen`.
   */
  const hookFailed = (source: string, c: AuthCommandIn, by: string, message: string): AuthCommandOut =>
    transactionSync(() => {
      const again = seenGet(source, c.id);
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

  /** What slice 1 refuses before any write (§7's interim, §15 rows 2 and 3). */
  const refusal = (options: BetterAuthOptions, source: string, c: AuthCommandIn): Permanent | null => {
    if (deps.sharded) return new Permanent("CommandNotRoutable", "commands at N > 1 Auth shards land with #235 slice 2");
    if (source !== SYSTEM_SOURCE) return new Permanent("CommandRefused", `only ${SYSTEM_SOURCE} sends Auth commands until #235's tenant checks (slice 3)`);
    if (!COMMAND_MODEL_SET.has(c.model)) return new Permanent("CommandRefused", `${c.model} rows are never written by command (only ${COMMAND_MODELS.join(", ")})`);
    if (c.model === "session" && c.op === "create") return new Permanent("CommandRefused", "sessions are never created by command");
    if (c.model === "session" && c.op === "update" && ["activeOrganizationId", "activeTeamId"].some((f) => c.data[f] !== undefined && c.data[f] !== null)) {
      return new Permanent("CommandRefused", "a session's active organization or team is set through set-active's checks (#235 slice 3); a command may only clear it");
    }
    if (c.model === "session" && c.op === "update" && SESSION_IDENTITY.some((f) => c.data[f] !== undefined)) {
      return new Permanent("CommandRefused", "a session's token and userId are never set by command");
    }
    if (c.op !== "create" && c.data.id !== undefined) return new Permanent("ValidationError", "a command never changes a row's id");
    if (deps.hooks.missed.length) {
      return new Permanent("CommandUnsupported", `the database hooks of ${deps.hooks.missed.join(", ")} are unknown (a frozen plugin object): a command would skip them`);
    }
    const generateId = options.advanced?.database?.generateId;
    if (c.op === "create" && generateId === "serial") return new Permanent("CommandUnsupported", "a command's create carries the row id it drew: not with generateId \"serial\"");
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
   * One value of a command's JSON as the adapter takes it: a `date` from ms or an ISO string, a user's email in lower
   * case (as Better Auth writes and looks it up). A value the field cannot hold is a permanent `ValidationError`:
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
    return model === "user" && name === "email" ? (x as string).toLowerCase() : x;
  };
  const toDb = (options: BetterAuthOptions, model: string, data: Record<string, unknown>): Record<string, unknown> => {
    const fields = fieldsOf(options, model);
    return Object.fromEntries(Object.entries(data).map(([k, x]) => [k, valueToDb(model, k, fieldOf(fields, model, k), x)]));
  };
  const whereToDb = (options: BetterAuthOptions, model: string, where: unknown[]): Where[] => {
    const fields = fieldsOf(options, model);
    return where.map((w) => {
      const c = w as Where;
      const field = fieldOf(fields, model, c.field);
      const one = (x: unknown) => valueToDb(model, c.field, field, x);
      const list = c.operator === "in" || c.operator === "not_in";
      if (list && !Array.isArray(c.value)) throw new Permanent("ValidationError", `${model}.${c.field}: ${c.operator} takes a list`);
      return { ...c, value: (list ? (c.value as unknown[]).map(one) : one(c.value)) as Where["value"] };
    });
  };
  /** §6.1: the row after the command, its public fields only, as JSON (dates as ms). */
  const publicRow = (options: BetterAuthOptions, model: string, row: object): Record<string, unknown> => {
    const hidden = hiddenFieldsOf(model, fieldsOf(options, model), deps.hiddenUserFields);
    const shown = Object.entries(row).filter(([k, x]) => !hidden.has(k) && x !== undefined);
    return Object.fromEntries(shown.map(([k, x]: [string, unknown]) => [k, x instanceof Date ? x.getTime() : x]));
  };

  /**
   * The effect, inside the command's transaction (§4.4 step 2). Throws `Permanent` for a result that is a failure,
   * which rolls back whatever a hook wrote. A `before` hook that returns `false` cancels a write and Better Auth
   * answers `null`, as for a row that is not there: the row is read first, so the two get their own codes.
   */
  const effect = async (ctx: CommandContext, c: AuthCommandIn, t: Try): Promise<unknown> => {
    const hooks = getWithHooks(ctx.adapter, { options: ctx.options, hooks: watchHooks(deps.hooks.hooks(), c.model, t) });
    const db = await getCurrentAdapter(ctx.adapter);
    const model = c.model as Parameters<typeof hooks.createWithHooks>[1];
    const refusedBy = (hook: string) => new Permanent("CommandRefused", `a ${c.model} ${hook}.before database hook refused the write`);
    if (c.op === "create") {
      const created: object | null = await hooks.createWithHooks(toDb(ctx.options, c.model, c.data), model);
      if (!created) throw refusedBy("create");
      return publicRow(ctx.options, c.model, created);
    }
    const where = whereToDb(ctx.options, c.model, c.where);
    if (c.op === "deleteMany") {
      const count: unknown = await hooks.deleteManyWithHooks(where, model);
      if (count === null) throw refusedBy("delete");
      return { count: typeof count === "number" ? count : 0 };
    }
    const row = await db.findOne<{ id: string }>({ model: c.model, where });
    if (!row) throw new Permanent("NotFound", `no ${c.model} row matches the command's where`);
    // One row, by its id: a `where` that matches several names the one read here.
    const byId: Where[] = [{ field: "id", value: row.id }];
    if (c.op === "update") {
      const updated: object | null = await hooks.updateWithHooks(toDb(ctx.options, c.model, c.data), byId, model);
      if (!updated) throw refusedBy("update");
      return publicRow(ctx.options, c.model, updated);
    }
    await hooks.deleteWithHooks(byId, model);
    if (await db.findOne({ model: c.model, where: byId })) throw refusedBy("delete");
    return undefined;
  };

  /** A failure's code and whether it is permanent (§4.4 steps 3, 4). Unknown errors are transient: retried, reported. */
  const classify = (c: AuthCommandIn, e: unknown, t: Try): { permanent: true; code: string; message: string } | { permanent: false; message: string; hook?: string } => {
    if (e instanceof Permanent) return { permanent: true, code: e.code, message: e.message };
    const message = messageOf(e);
    // An endpoint-style error a database hook threw: its 4xx is the app's answer, a 5xx is a failure to retry.
    if (isAPIError(e) && !((e as { statusCode?: number }).statusCode! >= 500)) {
      const body = (e as { body?: { code?: unknown; message?: unknown } }).body;
      return { permanent: true, code: typeof body?.code === "string" ? body.code : "CommandRefused", message: typeof body?.message === "string" ? body.message : message };
    }
    // What a hook threw, a constraint its own write broke or its own fetch's timeout included, or the deadline it ran
    // into: the hook's failure, never the command's `Conflict`. Not counted when it only passes on what no hook can help
    // (§4.4 step 3).
    if (t.hookFailure) {
      const busy = isAPIError(e) && (e as { body?: { code?: unknown } }).body?.code === AUTH_BUSY;
      return { permanent: false, message, ...(busy || t.storageFailed ? {} : { hook: t.hookFailure.by }) };
    }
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
        Number.isFinite(c.createdAt);
      if (!ok) throw new Error(`applyCommands: command ${i} is malformed`);
      return c as AuthCommandIn;
    });
  };

  return {
    async apply(source: string, batch: unknown): Promise<AuthCommandOut[]> {
      if (typeof source !== "string" || !source) throw new Error("applyCommands: no source");
      const commands = checkBatch(batch);
      ensure();
      prune();
      const out: AuthCommandOut[] = [];
      const ctx = await deps.context();
      for (const c of commands) {
        // 1. Prepare.
        const hit = seenGet(source, c.id);
        if (hit) {
          out.push(hit);
          continue;
        }
        if (expired(c)) {
          out.push(permanent(source, c, "CommandExpired", ""));
          continue;
        }
        const refused = refusal(ctx.options, source, c);
        if (refused) {
          out.push(permanent(source, c, refused.code, refused.message));
          continue;
        }
        await commandsTest.afterPrepare?.(source, c.id);
        // 2. Commit: `seen` again, the effect, `seen` written, in one transaction.
        const t: Try = { deadline: 0, dead: false, hookFailure: null, storageFailed: false };
        try {
          const committed = async (): Promise<Stored> => {
            t.deadline = Date.now() + (commandsTest.deadlineMs ?? COMMAND_DEADLINE_MS);
            const again = seenGet(source, c.id);
            if (again) return again;
            const als = await getCurrentDBAdapterAsyncLocalStorage();
            const store = als.getStore();
            const result = await (store ? als.run({ ...store, adapter: watchAdapter(store.adapter, t) }, () => effect(ctx, c, t)) : effect(ctx, c, t));
            const stored: Stored = result === undefined ? { id: c.id, ok: true } : { id: c.id, ok: true, result };
            seenPut(source, stored);
            return stored;
          };
          // An `after` hook runs once the command is committed: its failure is logged, never the command's result.
          const onAfterCommitHookError = (e: unknown) => console.error(`ember: auth command ${c.id} (${c.model}.${c.op}): an after hook failed`, e);
          out.push(await runWithTransaction(ctx.adapter, committed, { onAfterCommitHookError }));
        } catch (e) {
          // Another call committed the command meanwhile: its stored result.
          const after = seenGet(source, c.id);
          if (after) {
            out.push(after);
            continue;
          }
          const k = classify(c, e, t);
          if (!k.permanent) {
            // 3. Transient: `retry`, and the batch ends here (the pair is a FIFO), unless a hook failed once too often.
            const answer: AuthCommandOut = k.hook ? hookFailed(source, c, k.hook, k.message) : { id: c.id, retry: k.message.slice(0, 500) };
            out.push(answer);
            if ("retry" in answer) break;
            continue;
          }
          // 4. Permanent: written after `seen` again, in its own transaction.
          out.push(permanent(source, c, k.code, k.message.slice(0, 1000)));
        }
      }
      return out;
    },
  };
}
