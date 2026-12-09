/**
 * Better Auth's adapter conformance suite (@better-auth/test-utils) at N = 2 through the adapter's router (#217 c3a,
 * docs/design/auth-sharding.md §18 c3a). The suite's adapter is shard 1's; the suite draws untagged ids, which the
 * owner rule places on shard 0, so every operation it makes is classified, sent through `Auth.remote` and served by
 * shard 0's router, and every directory key it writes is reserved by shard 0, the committing shard (RB3-3), with the
 * directory of either shard. N = 1 runs the same suite unchanged in workerd (`test/adapter.test.ts`, all 460).
 *
 * The tests the router refuses are disabled by name (`DISABLED`, `adapter-suite-disabled.ts`), each with the clause kind
 * that makes it unroutable; `shard-router.test.ts` pins the list and asserts `AuthNotRoutable` for each kind.
 *
 * Deterministic placement: the suite builds a user's email from an id it draws (`user-<id>@email.com`, through
 * `customIdGenerator`), so the generator below draws only ids whose email's directory shard is not `EXEC`. Every
 * sign-up's lookup of its email inside its transaction then reads another shard, which c3b's re-run serves: refused,
 * every run (`transaction-read`), never by the luck of a random email landing on `EXEC`.
 */
import {
  authFlowTestSuite,
  caseInsensitiveTestSuite,
  joinsTestSuite,
  normalTestSuite,
  numberIdTestSuite,
  testAdapter,
  transactionsTestSuite,
  uuidTestSuite,
} from "@better-auth/test-utils/adapter";
import type { BetterAuthOptions } from "better-auth";
import { doSqliteAdapter } from "../../src/adapter.ts";
import { migrate, tableSpecs } from "../../src/ddl.ts";
import { generateId } from "@better-auth/core/utils/id";
import { importPlaceKey, place } from "../../src/routing.ts";
import { DIRECTORY_TABLES_DDL, directoryTriggersDDL } from "../../src/shards/directory.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { createDirectory, type Directory, type DirectoryRpc } from "../../src/shards/reservations.ts";
import { createRouter, type RemoteOp, type Router } from "../../src/shards/router.ts";
import { Gate, KEY, sqlite } from "./directory-harness.ts";
import { DISABLED } from "./adapter-suite-disabled.ts";

const N = 2;
/** The shard the suite's adapter runs on. */
const EXEC = 1;
const placeKey = importPlaceKey(KEY);

interface Node {
  store: ReturnType<typeof sqlite>;
  dir: Directory | null;
  router: Router | null;
}
const nodes: Node[] = Array.from({ length: N }, (_, i) => ({ store: sqlite(() => false, i, new Gate()), dir: null, router: null }));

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
    });
    const router = createRouter({
      n: N,
      self,
      placeKey: () => placeKey,
      sql: node.store.sql,
      keys: () => dir.keys,
      remote: async (to, m: RemoteOp) => structuredClone(await nodes[to]!.router!.serve(structuredClone(m))),
      reserve: (wanted, fn) => dir.withKeys(wanted, fn),
      reserved: (kind, key) => dir.reserved(kind, key),
    });
    node.dir = dir;
    node.router = router;
    return doSqliteAdapter(node.store.executor, {
      debugLogs: { isRunningAdapterTests: true },
      directory: { keyColumns: (t) => dir.keyColumns(t), prepareWrite: (t, row, prev, o) => dir.prepareWrite(t, row, prev, o) },
      router,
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

/** The suite's id generator: Better Auth's own, keeping only ids whose `user-<id>@email.com` has its directory shard off `EXEC`. */
async function idOffExec(): Promise<string> {
  for (;;) {
    const id = generateId();
    if ((await place(await placeKey, `email:user-${id}@email.com`.toLowerCase())) % N !== EXEC) return id;
  }
}

const { execute } = await testAdapter({
  customIdGenerator: idOffExec,
  adapter: async (options) => {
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
  },
  runMigrations: (options) => {
    const specs = tableSpecs(options);
    for (const [self, node] of nodes.entries()) {
      migrate(node.store.sql, options, { destructive: true, withReferences: false });
      for (const stmt of [...DIRECTORY_TABLES_DDL, ...QUEUE_DDL, ...directoryTriggersDDL(specs, self)]) node.store.sql.exec(stmt);
    }
  },
  tests: [
    normalTestSuite({ disableTests: DISABLED.normal }),
    transactionsTestSuite({ disableTests: DISABLED.transactions }),
    authFlowTestSuite({ disableTests: DISABLED.authFlow }),
    joinsTestSuite({ disableTests: DISABLED.joins }),
    numberIdTestSuite({ disableTests: DISABLED.numberId }),
    uuidTestSuite({ disableTests: DISABLED.uuid }),
    caseInsensitiveTestSuite({ disableTests: DISABLED.caseInsensitive }),
  ],
});

execute();
