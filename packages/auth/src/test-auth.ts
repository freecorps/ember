/**
 * The Auth DO of a test (`./test.ts`): the app's tables on `node:sqlite`, with the triggers that journal a write in its own
 * transaction (`replicaJournalDDL`) and the runtime's reader, which turns the journal into the rows of each organization's
 * shard. The component's functions run without Better Auth, so without its hooks, which a write of the component does not
 * have on Convex either; `ctx.authCommands` and `ctx.authAdmin` run through it (`./test-commands.ts`), as in the Auth DO.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { AuthAdminRun, AuthReplicaSpec as RuntimeSpec } from "@freecorps/ember-runtime/auth-replicas";
import type { AuthAdminHost, SqlDriver } from "@freecorps/ember-server";
import { authReplicaSpec, replicaTablesOf, codegenOptions } from "./codegen.ts";
import { migrate, replicaJournalDDL, ssoGuardDDL } from "./ddl.ts";
import { isEmberAuthConfig, resolveAuthConfig, type AuthSession, type EmberAuthConfig, type EmberAuthFactory } from "./define.ts";
import { activeOrgDDL } from "./active-org.ts";
import { organizationGuardDDL } from "./one-member.ts";
import { appClaimsOf } from "./app-claims.ts";
import { sessionClaims } from "./options.ts";
import { sessionSubscriptionOf } from "./session-events.ts";
import { testCommands } from "./test-commands.ts";
import { testLimit } from "./test-limits.ts";
import { taggedId } from "./test-shards.ts";
import { AuthTestStore } from "./test-store.ts";
import { guardedClaims, loadAuthConfig, type MissingOption, missingOptions, readingConfig, refuseHoles, tellMissing } from "./test-todos.ts";

type RuntimeEntry = typeof import("@freecorps/ember-runtime/auth-replicas");

/** @internal The runtime is an optional peer: only this entry needs it. */
export async function runtimeEntry(load: () => Promise<RuntimeEntry> = () => import("@freecorps/ember-runtime/auth-replicas")): Promise<RuntimeEntry> {
  try {
    return await load();
  } catch (e) {
    const { code, message } = e as { code?: unknown; message?: string };
    if (code !== "ERR_MODULE_NOT_FOUND" || !message?.includes("ember-runtime")) throw e;
    throw new Error("@freecorps/ember-auth/test needs @freecorps/ember-runtime, which copies auth rows into the organizations' shards: install it (bun add @freecorps/ember-runtime), in the version of @freecorps/ember-auth", { cause: e });
  }
}

/** Rows for one shard, as one delivery. `done`: it has them. */
export interface AuthDelivery {
  shard: string;
  rows: Array<{ table: string; id: string | number; op: "upsert" | "delete"; doc?: Record<string, unknown> }>;
  done(): void;
}

/** Rows of a delivery, as the runtime's default. */
const BATCH = 100;

/** What sends a shard's commands: its database, what schedules an `onComplete`, and what the shards do not have yet, delivered. */
export interface CommandSender {
  shard: string;
  driver: SqlDriver;
  onComplete(fn: string, args: unknown): void;
  /** After each call to the Auth shard, before its answer is recorded. */
  deliver(): void;
}

/**
 * `now`, never the same twice, as Convex's: rows of one millisecond have an order. Made out here, and `now` must hold nothing
 * of the test: SQLite keeps the function, which the collector does not see, so one that reaches its own database (a closure
 * holds all of the scope it is made in) keeps the test's databases for the life of the process.
 */
function increasing(now: () => number): () => number {
  let last = 0;
  return () => (last = Math.max(now(), last + 0.001));
}

/** `shards`: how many Auth shards, instead of the config's `ember.shards`. */
type TestAuthOptions = { config: unknown; env: Record<string, unknown>; now: () => number; shards?: number | undefined };
async function open(o: TestAuthOptions) {
  const { config } = o;
  if (!isEmberAuthConfig(config)) throw new Error("@freecorps/ember-auth/test: the default export of ember/auth.config.ts is not a defineAuth(...)");
  const runtime = await runtimeEntry();
  return readingConfig(config, (missing) => {
    try {
      const auth = openOver(config, runtime, o, missing);
      tellMissing(config, missing);
      return auth;
    } catch (e) {
      // (What a plugin, or `ember.replicate`, lacks may be one of them.)
      if (missing.length && e instanceof Error && !e.message.includes(missing[0]!.what)) e.message += `\nThis may be because ${missingOptions(missing)}`;
      throw e;
    }
  });
}

function openOver(config: EmberAuthConfig | EmberAuthFactory, runtime: RuntimeEntry, { env, now, shards }: TestAuthOptions, missing: readonly MissingOption[]) {
  refuseHoles(resolveAuthConfig(config, env) as EmberAuthConfig, missing);
  const { authReplicaReader, ensureReplicationTables, REPLICATION_TABLE } = runtime;
  const spec = authReplicaSpec(config);
  // As the deploy reads it, without an env: the tables do not depend on one.
  const options = codegenOptions(config);
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...params: unknown[]) {
      const statement = db.prepare(query);
      const values = params as SQLInputValue[];
      const rows = statement.columns().length ? (statement.all(...values) as Record<string, unknown>[]) : (statement.run(...values), []);
      return { toArray: () => rows };
    },
  };
  const storage = sql as unknown as SqlStorage;
  migrate(sql, options);
  for (const s of [...organizationGuardDDL(options), ...activeOrgDDL(options, false), ...ssoGuardDDL(options)]) sql.exec(s);
  const reader = spec && authReplicaReader(spec as unknown as RuntimeSpec);
  if (spec) {
    ensureReplicationTables(storage);
    for (const s of replicaJournalDDL(options, null, spec.tables.some((t) => t.model === "subscription"))) sql.exec(s);
  }
  const resolved = resolveAuthConfig(config, env) as EmberAuthConfig;
  const commands = testCommands({ config: resolved, env, db, sql, options, shards, now });
  db.function("ember_test_now", increasing(now));
  const store = new AuthTestStore(sql, options, "ember_test_now", commands.shards > 1 ? taggedId : undefined, missing.length ? `. ${missingOptions(missing)}` : "");
  const appClaims = appClaimsOf(resolved);
  const claimsOf = sessionClaims(resolved, true, appClaims && guardedClaims(appClaims, { user: store.fieldsOf("user"), session: store.fieldsOf("session") }, missing));
  const events = sessionSubscriptionOf(resolved.ember, "ember/auth.config.ts") !== null;
  const adminLimit = testLimit(runtime.AUTH_ADMIN_DEADLINE_MS, "the call is `Unavailable`");
  /**
   * Better Auth never starts on a config with a hole: what is missing may be the hook that refuses. The app may catch this and
   * answer as if it had been refused, so the call of the test that ran it fails too (`refused`).
   */
  let refusal: Error | undefined;
  const whole = (what: string): void => {
    if (missing.length) throw (refusal = new Error(`${what} runs through the app's Better Auth, whose hooks and plugins may refuse it, and ${missingOptions(missing)}\nPort them for a test that needs this`));
  };
  /** The commands told to be waiting: once each. */
  const waiting = new Set<string>();

  return {
    /** The tables that the shards have of the auth rows (`replicaTablesOf`). */
    replicas: replicaTablesOf(spec),
    /** The Auth shards of the test. */
    shards: commands.shards,
    /** Whether the app has session events, which a test does not send. */
    events,
    begin: () => void sql.exec("BEGIN"),
    /** Keeps the transaction's writes, and answers what the shards do not have yet, in order. */
    commit(): AuthDelivery[] {
      const waited = reader ? Number(sql.exec(`SELECT COALESCE(MAX(seq), 0) AS n FROM ${REPLICATION_TABLE}`).toArray()[0]!.n) : 0;
      while (reader?.convert(storage, 200, now())) {
        // The journal, in pages.
      }
      // A row that a shard refused before goes as it is now, as in the resync that an operator asks for in production: put
      // right or deleted, it no longer holds back the others.
      if (waited) sql.exec(`DELETE FROM ${REPLICATION_TABLE} AS old WHERE seq <= ? AND EXISTS (SELECT 1 FROM ${REPLICATION_TABLE} AS n WHERE n.seq > old.seq AND n.target = old.target AND n.tbl = old.tbl AND n.sid = old.sid)`, waited);
      sql.exec("COMMIT");
      const pending = reader ? sql.exec(`SELECT seq, target, tbl, sid, op, doc FROM ${REPLICATION_TABLE} ORDER BY seq`).toArray() : [];
      const out: AuthDelivery[] = [];
      for (const shard of new Set(pending.map((r) => String(r.target)))) {
        const all = pending.filter((r) => r.target === shard);
        for (let i = 0; i < all.length; i += BATCH) {
          const rows = all.slice(i, i + BATCH);
          out.push({
            shard,
            rows: rows.map((r) => ({ table: String(r.tbl), id: JSON.parse(String(r.sid)) as string | number, op: r.op as "upsert" | "delete", ...(r.doc === null ? {} : { doc: JSON.parse(String(r.doc)) as Record<string, unknown> }) })),
            done: () => {
              for (const r of rows) sql.exec(`DELETE FROM ${REPLICATION_TABLE} WHERE seq = ?`, r.seq);
            },
          });
        }
      }
      return out;
    },
    rollback: () => void sql.exec("ROLLBACK"),
    /** What was written since the last call: whether a user, one who is in no organization (no shard has the row), a session. */
    written: () => store.written(),
    /** When a shard's commands are due (null: none waits). */
    commandsAt: (driver: SqlDriver): number | null => (runtime.cmdTablesExist(driver) ? runtime.cmdNextAt(driver) : null),
    /** Sends the commands of a shard that are due, as its alarm does (`authCommandsTurn`), one Auth shard after the other. */
    async send({ shard, driver, onComplete, deliver }: CommandSender): Promise<void> {
      await runtime.cmdResolveKeys(driver, commands.shards, (kind, key) => commands.resolve(env, kind, key));
      for (const { target, dueAt } of runtime.cmdPairs(driver)) {
        if (dueAt > now()) continue;
        let broken: { error: unknown } | undefined;
        const completed: Array<[string, unknown]> = [];
        await runtime.cmdSendPair(driver, target, {
          shards: commands.shards,
          timeoutMs: Infinity,
          backoff: (attempts) => runtime.cmdBackoff(attempts),
          apply: async (at, rows) => {
            try {
              whole("A command of ctx.authCommands");
              const answers = await commands.apply(env, at, shard, rows);
              const last = answers.at(-1);
              const row = rows[answers.length - 1];
              if (last && "retry" in last && row && !waiting.has(row.id)) {
                waiting.add(row.id);
                console.warn(`convexTest: authCommands.${row.model}.${row.op} waits, and is tried again: ${last.retry}`);
              }
              return answers;
            } catch (error) {
              // Not a command's failure, which is an answer: the app's auth does not start, or this is a bug.
              broken = { error };
              throw error;
            } finally {
              deliver();
            }
          },
          onComplete: (fn, args) => void completed.push([fn, args]),
          failed: (row, e) => console.warn(runtime.cmdFailedLine(row, e)),
        });
        if (broken) throw broken.error;
        for (const [fn, args] of completed) onComplete(fn, args);
      }
    },
    /** `ctx.authAdmin` of an action in `source`. `ended`: a call that answered at its limit is over too. */
    admin(source: string, run: AuthAdminRun | undefined): { host: AuthAdminHost; ended(): Promise<unknown> } {
      let last: Promise<unknown> = Promise.resolve();
      const noted = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => (...a: A): Promise<R> =>
        adminLimit()(
          () => {
            const p = fn(...a);
            last = p.catch(() => {});
            return p;
          },
          () => new Error(`the Auth shard did not answer within ${runtime.AUTH_ADMIN_DEADLINE_MS} ms`),
        );
      if (missing.length) {
        const no = async (): Promise<never> => whole("ctx.authAdmin") as never;
        return { host: { read: no, write: no }, ended: () => last };
      }
      const hook = { ...commands, apply: noted(commands.apply), read: noted(commands.read) };
      return { host: runtime.authAdminHost({ env: env as never, hook: hook as never, source, run, spend: () => {}, untimed: true }), ended: () => last };
    },
    /** A function of the component, by its local name (`adapter:create`). One that fails undoes what it wrote, alone. */
    call(kind: "query" | "mutation", fn: string, args: unknown): unknown {
      if (kind === "query") return store.call(kind, fn, args);
      sql.exec("SAVEPOINT ember_call");
      try {
        const out = store.call(kind, fn, args);
        sql.exec("RELEASE ember_call");
        return out;
      } catch (e) {
        sql.exec("ROLLBACK TO ember_call");
        sql.exec("RELEASE ember_call");
        throw e;
      }
    },
    /** The claims that Ember's token has for this session of this user; null when the test has no such session. */
    async claims(userId: string, sessionId: string): Promise<Record<string, unknown> | null> {
      const session = store.session(sessionId, userId);
      return session && claimsOf(session as AuthSession);
    },
    missing: missing.length ? missingOptions(missing) : "",
    /** The error of a call to Better Auth that did not start, once. */
    refused(): Error | undefined {
      const e = refusal;
      refusal = undefined;
      return e;
    },
    close: () => db.close(),
  };
}
/** `load`: reads ember/auth.config.ts for it, before any module of the app that may import the file. */
export const openTestAuth = Object.assign(open, { load: loadAuthConfig });
export type TestAuth = Awaited<ReturnType<typeof openTestAuth>>;
