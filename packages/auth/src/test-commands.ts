/**
 * The Auth DO of a test (`./test-auth.ts`) as `ctx.authCommands` and `ctx.authAdmin` find it (#242): Better Auth itself over the
 * test's database, with the app's plugins and database hooks, and the Auth DO's own applier (`./commands.ts`). Made at the
 * first command or read, since a suite may have none; with several Auth shards, one for each that is called (`./test-shards.ts`).
 */
import type { DatabaseSync } from "node:sqlite";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { doSqliteAdapter, type SqlExecutor } from "./adapter.ts";
import { COMMAND_DEADLINE_MS, createCommandApplier, type AuthCommandIn, type AuthCommandOut, type AuthReadIn, type AuthReadOut, type CommandContext } from "./commands.ts";
import { type SqlLike, usesNumericIds } from "./ddl.ts";
import { assertShardable, type EmberAuthConfig } from "./define.ts";
import { hiddenUserFieldsOf } from "./hidden.ts";
import { hiddenByInit, shownFields } from "./init-fields.ts";
import { resolveAuthOptions } from "./options.ts";
import { captureDatabaseHooks } from "./plugin-hooks.ts";
import { isAuthShardCount } from "./routing.ts";
import { stringEnv } from "./settings.ts";
import { testLimit } from "./test-limits.ts";
import { type TestShard, testShards } from "./test-shards.ts";
import { highestId } from "./test-store.ts";

/** What the runtime sends to (`EmberAuthHook.commands`). */
export interface TestCommands {
  shards: number;
  resolve(env: unknown, kind: string, key: string): Promise<number>;
  apply(env: unknown, target: number, source: string, batch: AuthCommandIn[]): Promise<AuthCommandOut[]>;
  read(env: unknown, target: number, source: string, query: AuthReadIn): Promise<AuthReadOut>;
}

/** `shards`: how many Auth shards the test has, instead of the config's. */
export function testCommands(o: { config: EmberAuthConfig; env: Record<string, unknown>; db: DatabaseSync; sql: SqlLike; options: BetterAuthOptions; shards?: number | undefined; now: () => number }): TestCommands {
  const { config, sql, env } = o;
  const n = o.shards ?? config.ember?.shards ?? 1;
  if (!isAuthShardCount(n)) throw new Error(`convexTest: authShards must be a power of two from 1 to 64 (got ${String(n)})`);
  if (n > 1) assertShardable(config);

  let open = 0;
  /** A transaction of its own, or, inside one, a part of it that rolls back alone. */
  const begin = () => {
    const name = `ember_tx${open++}`;
    sql.exec(`SAVEPOINT ${name}`);
    return (ok: boolean) => {
      open--;
      if (!ok) sql.exec(`ROLLBACK TO ${name}`);
      sql.exec(`RELEASE ${name}`);
    };
  };
  const transaction = <R>(fn: () => R): R => {
    const end = begin();
    let ok = false;
    try {
      const out = fn();
      ok = true;
      return out;
    } finally {
      end(ok);
    }
  };
  const executor: SqlExecutor = {
    exec(query, given) {
      const statement = o.db.prepare(query);
      const params = given.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x));
      if (statement.columns().length) return { rows: statement.all(...params) as Record<string, unknown>[], rowsWritten: 0 };
      const changes = Number(statement.run(...params).changes);
      return { rows: [], rowsWritten: changes, changes };
    },
    reportsChanges: true,
    async transaction(fn) {
      const end = begin();
      let ok = false;
      try {
        const out = await fn(executor);
        ok = true;
        return out;
      } finally {
        end(ok);
      }
    },
  };

  const limit = testLimit(COMMAND_DEADLINE_MS, "the command is undone, and tried again,");
  const start = (shard: TestShard | undefined) => {
    // Read before any plugin starts, as the Auth DO does.
    const shown = shownFields(config, false);
    const options = resolveAuthOptions(config, {
      project: "test",
      secret: stringEnv(env, "EMBER_AUTH_SECRET") ?? stringEnv(env, "BETTER_AUTH_SECRET") ?? "the secret of a test: nothing here is secret",
      ...(config.baseURL === undefined ? { baseURL: "http://localhost" } : {}),
      local: true,
      // The rows that hooks write (several shards have no integer ids).
      database: doSqliteAdapter(executor, shard?.adapter ?? (usesNumericIds(o.options) ? { rowidFloor: (table) => highestId(sql, table) } : undefined)),
      ...(shard ? { shards: shard.placement } : {}),
    });
    const hooks = captureDatabaseHooks(options);
    const auth = hooks.start(() => betterAuth(options));
    const context = auth.$context.then((c) => {
      const hidden = shown && hiddenByInit(shown, c.options);
      if (hidden) throw hidden;
      return c as unknown as CommandContext;
    });
    context.catch(() => {});
    const applier = createCommandApplier({
      sql: sql as unknown as SqlStorage,
      transaction,
      context: () => context,
      hooks,
      hiddenUserFields: hiddenUserFieldsOf(config),
      ember: config.ember,
      now: o.now,
      bounded: () => {
        const its = limit();
        return (run, _until, late) => its(run, late);
      },
      ...(shard ? { shards: shard.commands } : {}),
    });
    return { applier, context };
  };
  const started = new Map<number, ReturnType<typeof start>>();
  const on = (target: number) => {
    let at = started.get(target);
    if (!at) started.set(target, (at = start(shards?.make(target))));
    return at;
  };
  const shards = n > 1 ? testShards({ n, sql, options: o.options, start: async (k) => (await on(k).context) as unknown as { internalAdapter: object } }) : undefined;

  return {
    shards: n,
    // Whichever: a command by a directory key runs where the row is, found as it is applied.
    resolve: async () => 0,
    async apply(_env, target, source, batch) {
      const out: AuthCommandOut[] = [];
      for (const { key, ...command } of batch) {
        const [answer] = await on((key && shards?.holder(key.kind, key.key)) ?? target).applier.apply(source, [command]);
        out.push(answer!);
        if ("retry" in answer!) break;
      }
      return out;
    },
    read: async (_env, target, source, query) => on(target).applier.read(source, query),
  };
}
