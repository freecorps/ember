/**
 * The Auth DO of a test (`./test.ts`): the app's tables on `node:sqlite`, with the triggers that journal a write in its own
 * transaction (`replicaJournalDDL`) and the runtime's reader, which turns the journal into the rows of each organization's
 * shard. No Better Auth instance, so none of its hooks: a write of the component has none on Convex either.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { AuthReplicaSpec as RuntimeSpec } from "@freecorps/ember-runtime/auth-replicas";
import { authReplicaSpec, authReplicaTables, codegenOptions } from "./codegen.ts";
import { migrate, replicaJournalDDL, ssoGuardDDL } from "./ddl.ts";
import { isEmberAuthConfig, resolveAuthConfig, type AuthSession } from "./define.ts";
import { organizationGuardDDL } from "./one-member.ts";
import { sessionClaims } from "./options.ts";
import { AuthTestStore } from "./test-store.ts";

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

export async function openTestAuth({ config, env, now }: { config: unknown; env: Record<string, unknown>; now: () => number }) {
  if (!isEmberAuthConfig(config)) throw new Error("@freecorps/ember-auth/test: the default export of ember/auth.config.ts is not a defineAuth(...)");
  const { authReplicaReader, ensureReplicationTables, REPLICATION_TABLE } = await runtimeEntry();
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
  for (const s of [...organizationGuardDDL(options), ...ssoGuardDDL(options)]) sql.exec(s);
  const reader = spec && authReplicaReader(spec as unknown as RuntimeSpec);
  if (spec) {
    ensureReplicationTables(storage);
    for (const s of replicaJournalDDL(options, null, spec.tables.some((t) => t.model === "subscription"))) sql.exec(s);
  }
  // Never the same twice, as Convex's: rows of one millisecond have an order.
  let last = 0;
  const store = new AuthTestStore(sql, options, () => (last = Math.max(now(), last + 0.001)));
  const claimsOf = sessionClaims(resolveAuthConfig(config, env), true);
  /** The users written in the transaction that is open. */
  let users = new Set<string>();

  return {
    /** The tables that the shards have of the auth rows (`authReplicaTables`). */
    replicas: authReplicaTables(config),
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
    rollback() {
      users = new Set();
      sql.exec("ROLLBACK");
    },
    /** Whether the writes since the last call wrote a user who is in no organization: no shard has the row. */
    userWithoutOrganization(): boolean {
      const written = users;
      users = new Set();
      return [...written].some((id) => store.has("user", id) && !store.isMember(id));
    },
    /** A function of the component, by its local name (`adapter:create`). One that fails undoes what it wrote, alone. */
    call(kind: "query" | "mutation", fn: string, args: unknown): unknown {
      if (kind === "query") return store.call(kind, fn, args);
      sql.exec("SAVEPOINT ember_call");
      try {
        const out = store.call(kind, fn, args);
        for (const id of store.usersWritten()) users.add(id);
        sql.exec("RELEASE ember_call");
        return out;
      } catch (e) {
        store.usersWritten();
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
    close: () => db.close(),
  };
}
export type TestAuth = Awaited<ReturnType<typeof openTestAuth>>;
