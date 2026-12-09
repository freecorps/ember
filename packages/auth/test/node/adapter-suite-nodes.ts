/**
 * The two Auth shards Better Auth's adapter suite runs on (#217 c3a, c3b): shard `EXEC`'s adapter is the suite's, the
 * other serves its remote operations through `Auth.remote`, each with the full directory and the router.
 */
import type { BetterAuthOptions } from "better-auth";
import { expect } from "vitest";
import { doSqliteAdapter } from "../../src/adapter.ts";
import { migrate, tableSpecs } from "../../src/ddl.ts";
import { importPlaceKey } from "../../src/routing.ts";
import { DIRECTORY_TABLES_DDL, directoryTriggersDDL } from "../../src/shards/directory.ts";
import { createPlacement } from "../../src/shards/placement.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { createDirectory, type Directory, type DirectoryRpc } from "../../src/shards/reservations.ts";
import { createRouter, type RemoteOp, type Router } from "../../src/shards/router.ts";
import { Gate, KEY, sqlite } from "./directory-harness.ts";

export const N = 2;
/** The shard the suite's adapter runs on. */
export const EXEC = 1;
export const placeKey = importPlaceKey(KEY);

interface Node {
  store: ReturnType<typeof sqlite>;
  dir: Directory | null;
  router: Router | null;
}

/** `placed`: each node's adapter has Ember's placement (c1), so Better Auth's own ids are tagged in its bucket. */
export function suiteNodes(o: { placed?: boolean } = {}) {
  const nodes: Node[] = Array.from({ length: N }, (_, i) => ({ store: sqlite(() => false, i, new Gate()), dir: null, router: null }));
  // Ember's placement per node (c1), its ids pinned through the node's router (#217 c3b).
  const placements = nodes.map((node, self) => createPlacement({ n: N, self, placeKey: () => placeKey, pin: (model, v, draw) => (node.router ? node.router.pin(model, v, draw) : draw()) }));
  /**
   * Every transaction the suite's shard ran through its router, with its runs (the re-run's, #217 c3b), in order, for
   * the whole `suiteNodes()` (every build of it): `perTx[i]` is the i-th transaction's runs and the test that ran it.
   */
  const runs = { transactions: 0, reruns: 0, perTx: [] as { test: string; runs: number }[] };

  const directoryStub = (to: number): DirectoryRpc => ({
    reserve: async (m) => structuredClone(await nodes[to]!.dir!.reserve(structuredClone(m))),
    queryKey: async (m) => structuredClone(await nodes[to]!.dir!.queryKey(structuredClone(m))),
    deliver: async (m) => structuredClone(await nodes[to]!.dir!.deliver(structuredClone(m))),
  });

  /** Every shard's adapter for `options`: shard `EXEC`'s is the suite's; the others serve its remote operations. */
  function build(options: BetterAuthOptions) {
    const specs = tableSpecs(options);
    const adapters = nodes.map((node, self) => {
      const dir = createDirectory({
        n: N,
        self,
        placeKey: () => placeKey,
        sql: node.store.sql,
        tx: node.store.tx,
        now: () => Date.now(),
        stub: directoryStub,
        specs,
        arm: async () => {},
        genericDuplicates: false,
        // The re-run (#217 c3b): a key written without a grant inside a transaction is its need.
        need: (kind, key, owner) => router.needReservation(kind, key, owner),
        inTransaction: () => router.inTransaction(),
      });
      const router: Router = createRouter({
        n: N,
        self,
        placeKey: () => placeKey,
        sql: node.store.sql,
        keys: () => dir.keys,
        remote: async (to, m: RemoteOp) => structuredClone(await nodes[to]!.router!.serve(structuredClone(m))),
        reserve: (wanted, fn) => dir.withKeys(wanted, fn),
        reserved: (kind, key) => dir.reserved(kind, key),
        scoped: (fn) => dir.scoped(fn),
      });
      node.dir = dir;
      node.router = router;
      const counted: Pick<Router, "wrap" | "transaction"> = {
        wrap: router.wrap,
        transaction: (go) => {
          runs.transactions++;
          const t = { test: expect.getState().currentTestName ?? "", runs: 0 };
          runs.perTx.push(t);
          return router.transaction((check) => {
            if (t.runs++ > 0) runs.reruns++;
            return go(check);
          });
        },
      };
      return doSqliteAdapter(node.store.executor, {
        debugLogs: { isRunningAdapterTests: true },
        ...(o.placed ? { placement: placements[self]! } : {}),
        directory: { keyColumns: (t) => dir.keyColumns(t), prepareWrite: (t, row, prev, o) => dir.prepareWrite(t, row, prev, o) },
        router: counted,
      });
    });
    // The serving shards' adapters exist (their routers' base methods) before the suite's makes its first call.
    adapters.forEach((a, i) => i !== EXEC && a(options));
    return adapters[EXEC]!;
  }

  /** The suite's cleanup (`deleteMany` with no `where`, a whole-tier scan the router refuses): every shard wiped here. */
  function wipe(model: string) {
    for (const node of nodes) {
      node.store.sql.exec(`DELETE FROM "${model.replaceAll('"', '""')}"`);
      for (const t of ["_ember_auth_bindings", "_ember_auth_dir", "_ember_auth_req_grants"]) node.store.sql.exec(`DELETE FROM "${t}"`);
    }
  }

  /** The suite's adapter: shard `EXEC`'s, with the cleanup above. */
  const adapter = async (options: BetterAuthOptions) => {
    const make = build(options);
    return (o: BetterAuthOptions) => {
      const a = make(o);
      const deleteMany = a.deleteMany.bind(a);
      a.deleteMany = (async (args: Parameters<typeof deleteMany>[0]) => {
        if (!args.where?.length) {
          wipe(args.model);
          return 0;
        }
        return deleteMany(args);
      }) as typeof a.deleteMany;
      return a;
    };
  };

  const runMigrations = (options: BetterAuthOptions) => {
    const specs = tableSpecs(options);
    for (const [self, node] of nodes.entries()) {
      // The directory's and queues' rows of an earlier pass would outlive the model tables migrate recreates: a binding
      // or grant naming a row gone. Cleared with them (review on #376).
      const internal = node.store.sql.exec(`SELECT "name" FROM sqlite_schema WHERE "type" = 'table' AND "name" LIKE '\\_ember\\_auth\\_%' ESCAPE '\\'`).toArray() as { name: string }[];
      for (const { name } of internal) node.store.sql.exec(`DELETE FROM "${name.replaceAll('"', '""')}"`);
      migrate(node.store.sql, options, { destructive: true, withReferences: false });
      for (const stmt of [...DIRECTORY_TABLES_DDL, ...QUEUE_DDL, ...directoryTriggersDDL(specs, self)]) node.store.sql.exec(stmt);
    }
  };

  /**
   * With `placed`, the session create hook Ember's options add at N > 1 (`options.ts`, §2.2): a session's id and token in
   * its user's bucket, so a lookup by token routes to the session's shard.
   */
  const overrideBetterAuthOptions = (_: BetterAuthOptions): Partial<BetterAuthOptions> =>
    o.placed ? { databaseHooks: { session: { create: { before: async (session) => ({ data: { ...session, ...placements[EXEC]!.sessionIds(session.userId) } }) } } } } : {};

  return { nodes, runs, adapter, runMigrations, overrideBetterAuthOptions };
}
