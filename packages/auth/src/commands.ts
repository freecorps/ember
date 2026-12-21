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
 * 3. **A transient failure** answers `retry` and ends the batch (the alarm backs the command off).
 * 4. **A permanent failure** is written to `seen` in a transaction of its own that checks `seen` first; with nothing
 *    there and the command past the cutoff, it answers `CommandExpired` instead (its own result may have expired), so
 *    a command never reports its own effect as a failure (model C/U seed `failNoRecheck`).
 *
 * What slice 1 accepts, until slice 3's tenant checks (§7): commands from `global:main` (a system source, §7.1), and
 * never a credential row (`account`, `verification`, `twoFactor`, `jwks`), a session create (or its `token` or
 * `userId` set), or a session's active org or team set to a value (`set-active`'s checks land with slice 3); every
 * other source answers `CommandRefused`.
 * At N > 1 Auth shards a command answers `CommandNotRoutable` until slice 2 (§15 row 2).
 */
import type { BetterAuthOptions } from "better-auth";
import { isAPIError } from "better-auth/api";
import { getAuthTables, getWithHooks } from "better-auth/db";
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { hiddenFieldsOf } from "./hidden.ts";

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
/** Rows that carry credentials, or the link between a user and a provider identity: never by command (§7.3, decision 18). */
const CREDENTIAL_MODELS = new Set(["account", "verification", "twoFactor", "jwks"]);
/** A session's identity: setting one by command would mint a session, which no source may do (§7.3). */
const SESSION_IDENTITY = ["token", "userId"];
const SEEN_PRUNE_BATCH = 100;

export const SEEN_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_auth_cmd_seen" ("source" TEXT NOT NULL, "id" TEXT NOT NULL, "result" TEXT NOT NULL, "rr" INTEGER NOT NULL DEFAULT 0, "at" INTEGER NOT NULL, PRIMARY KEY ("source", "id")) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_ember_auth_cmd_seen_at" ON "_ember_auth_cmd_seen" ("at")`,
];

/** Better Auth's database hooks, as its context collects them: each plugin's (from its `init`), then the app's. */
export type DatabaseHooksEntry = { source: string; hooks: NonNullable<BetterAuthOptions["databaseHooks"]> };

type Plugin = NonNullable<BetterAuthOptions["plugins"]>[number];

/**
 * The database hooks Better Auth runs (`context/helpers.mjs` `runPluginInit`: each plugin's `init` result, in plugin
 * order, then `options.databaseHooks`), which its context does not expose: each plugin with an `init` is replaced by a
 * copy whose `init` notes the hooks it returns, as `write-first.ts` does (the app's plugin objects are left as they
 * are). Call before `betterAuth(options)`; the getter answers once the context resolved.
 */
export function captureDatabaseHooks(options: BetterAuthOptions): () => DatabaseHooksEntry[] {
  const fromPlugins = new Map<number, DatabaseHooksEntry>();
  if (options.plugins) {
    options.plugins = options.plugins.map((p, i): Plugin => {
      const init = p.init;
      if (typeof init !== "function") return p;
      const see = (out: unknown) => {
        const hooks = (out as { options?: BetterAuthOptions } | undefined)?.options?.databaseHooks;
        if (hooks) fromPlugins.set(i, { source: `plugin:${p.id}`, hooks });
        return out;
      };
      const watched: typeof init = (ctx) => {
        const out: unknown = init.call(p, ctx);
        return (out instanceof Promise ? out.then(see) : see(out)) as ReturnType<typeof init>;
      };
      // Own properties and prototype kept: a plugin may be a class instance.
      const copy = Object.create(Object.getPrototypeOf(p) as object | null, Object.getOwnPropertyDescriptors(p)) as Plugin;
      return Object.defineProperty(copy, "init", { value: watched, enumerable: true, configurable: true, writable: true });
    });
  }
  return () => {
    const own = options.databaseHooks;
    return [...[...fromPlugins.entries()].sort(([a], [b]) => a - b).map(([, e]) => e), ...(own ? [{ source: "user", hooks: own }] : [])];
  };
}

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
  hooks: () => DatabaseHooksEntry[];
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
 * test can land another call carrying the same command in between (§5.4's two calls in flight).
 */
export const commandsTest: { afterPrepare?: (source: string, id: string) => Promise<void> } = {};

type Fields = ReturnType<typeof getAuthTables>[string]["fields"];
type Stored = AuthCommandOut & { ok: boolean };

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
  const seenPut = (source: string, r: Stored) => {
    sql.exec(`INSERT INTO "_ember_auth_cmd_seen" ("source", "id", "result", "rr", "at") VALUES (?, ?, ?, 0, ?)`, source, r.id, JSON.stringify(r), now());
  };
  /** §5.2: `seen` rows older than the retention, a bounded batch per call (every command's entry lives ≥ 31 days). */
  const prune = () => {
    sql.exec(`DELETE FROM "_ember_auth_cmd_seen" WHERE rowid IN (SELECT rowid FROM "_ember_auth_cmd_seen" WHERE "at" < ? ORDER BY "at" LIMIT ?)`, now() - SEEN_RETENTION_MS, SEEN_PRUNE_BATCH);
  };
  const expired = (c: AuthCommandIn) => now() - c.createdAt > COMMAND_CUTOFF_MS;
  const expiredResult = (c: AuthCommandIn): Stored => ({ id: c.id, ok: false, error: { code: "CommandExpired", message: `the command was issued more than 24 days ago and this Auth shard has no result for it: this delivery applied nothing (an earlier one may have)` } });

  /** §4.4 step 4: a permanent result, in its own transaction, after `seen` again (and the cutoff: §5.2). */
  const permanent = (source: string, c: AuthCommandIn, code: string, message: string): Stored =>
    transactionSync(() => {
      const again = seenGet(source, c.id);
      if (again) return again;
      const r: Stored = expired(c) ? expiredResult(c) : { id: c.id, ok: false, error: { code, message } };
      seenPut(source, r);
      return r;
    });

  /** What slice 1 refuses before any write (§7's interim, §15 rows 2 and 3). */
  const refusal = (options: BetterAuthOptions, source: string, c: AuthCommandIn): Permanent | null => {
    if (deps.sharded) return new Permanent("CommandNotRoutable", "commands at N > 1 Auth shards land with #235 slice 2");
    if (source !== SYSTEM_SOURCE) return new Permanent("CommandRefused", `only ${SYSTEM_SOURCE} sends Auth commands until #235's tenant checks (slice 3)`);
    if (CREDENTIAL_MODELS.has(c.model)) return new Permanent("CommandRefused", `${c.model} rows carry credentials: never written by command`);
    if (c.model === "session" && c.op === "create") return new Permanent("CommandRefused", "sessions are never created by command");
    if (c.model === "session" && c.op === "update" && ["activeOrganizationId", "activeTeamId"].some((f) => c.data[f] !== undefined && c.data[f] !== null)) {
      return new Permanent("CommandRefused", "a session's active organization or team is set through set-active's checks (#235 slice 3); a command may only clear it");
    }
    if (c.model === "session" && c.op === "update" && SESSION_IDENTITY.some((f) => c.data[f] !== undefined)) {
      return new Permanent("CommandRefused", "a session's token and userId are never set by command");
    }
    if (c.op !== "create" && c.data.id !== undefined) return new Permanent("ValidationError", "a command never changes a row's id");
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
  const effect = async (ctx: CommandContext, c: AuthCommandIn): Promise<unknown> => {
    const hooks = getWithHooks(ctx.adapter, { options: ctx.options, hooks: deps.hooks() });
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
  const classify = (c: AuthCommandIn, e: unknown): { permanent: true; code: string; message: string } | { permanent: false; message: string } => {
    if (e instanceof Permanent) return { permanent: true, code: e.code, message: e.message };
    const message = e instanceof Error ? e.message : String(e);
    // An endpoint-style error a database hook threw: its 4xx is the app's answer, a 5xx is a failure to retry.
    if (isAPIError(e) && !((e as { statusCode?: number }).statusCode! >= 500)) {
      const body = (e as { body?: { code?: unknown; message?: unknown } }).body;
      return { permanent: true, code: typeof body?.code === "string" ? body.code : "CommandRefused", message: typeof body?.message === "string" ? body.message : message };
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
        try {
          const committed = async (): Promise<Stored> => {
            const again = seenGet(source, c.id);
            if (again) return again;
            const result = await effect(ctx, c);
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
          const k = classify(c, e);
          if (!k.permanent) {
            // 3. Transient: `retry`, and the batch ends here (the pair is a FIFO).
            out.push({ id: c.id, retry: k.message.slice(0, 500) });
            break;
          }
          // 4. Permanent: written after `seen` again, in its own transaction.
          out.push(permanent(source, c, k.code, k.message.slice(0, 1000)));
        }
      }
      return out;
    },
  };
}
