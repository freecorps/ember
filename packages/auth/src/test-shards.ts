/**
 * `ember.shards` > 1 in a test (`./test-commands.ts`, #242): each Auth shard has its own Better Auth, placement and router
 * (`shards/router.ts`, the Auth DO's), over the test's one database, of whose rows it sees its own. So what a command, a read
 * or a hook may ask of the shards, and what it is refused, is the router's answer. What the Auth DO keeps in tables of its own
 * for the router is read from the rows themselves: the directory of the unique keys, the references to a user, the membership
 * mirror. They are never late, then, and no shard is down.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { BetterAuthOptions } from "better-auth";
import { toSqlValue, type DOSqliteAdapterConfig } from "./adapter.ts";
import type { CommandApplierDeps } from "./commands.ts";
import { ORG_USER_REFS, tableSpecs, type SqlLike, type TableSpec } from "./ddl.ts";
import { ownDeleteUser } from "./options.ts";
import { AUTH_BUCKETS, importPlaceKey, notRoutable, place, shardOf, taggedRandom } from "./routing.ts";
import { type KeySpec, keyOf, keySpecsOf, ownerOf } from "./shards/directory.ts";
import { outputs } from "./shards/mirror.ts";
import { createPlacement, ownerBucket, type ShardHooks } from "./shards/placement.ts";
import { COPY_FIELDS, REF_CHANGED, refTablesOf, userGone, userUnknown } from "./shards/refs.ts";
import { KeyTaken } from "./shards/reservations.ts";
import { type AdapterOp, createRouter, type InnerAdapter, LOCAL_MODELS, type OpArgs } from "./shards/router.ts";

type Row = Record<string, unknown>;
const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
/** Where a new root's row goes is a matter of this key: nothing here is secret. */
const PLACE_KEY = "e7".repeat(32);
/** The users that a shard registered with their home (`refAdd`; without the 60 s that it lasts, which a test may move its clock by between two steps), and those that were deleted. In tables, so that a transaction which rolls back takes them along. */
const [REGISTERED, GONE] = ["_ember_test_registered", "_ember_test_gone"];

/** The id of a row that the test writes, by its logical fields: with its owner's tag, or, a user's or an organization's, that of any shard. */
export const taggedId = (model: string, row: Row): string => taggedRandom(ownerBucket(model, row) ?? Math.floor(Math.random() * AUTH_BUCKETS));

export interface TestShardsDeps {
  n: number;
  sql: SqlLike;
  options: BetterAuthOptions;
  /** The Better Auth of a shard, started. */
  start(shard: number): Promise<{ internalAdapter: object }>;
}
export interface TestShard {
  /** For the shard's `doSqliteAdapter`. */
  adapter: Pick<DOSqliteAdapterConfig, "placement" | "router" | "directory">;
  placement: ShardHooks;
  commands: NonNullable<CommandApplierDeps["shards"]>;
}

export function testShards({ n, sql, options, start }: TestShardsDeps) {
  const specs = tableSpecs(options);
  const keys = keySpecsOf(specs);
  const { member, org, tm, team } = outputs(options);
  const user = specs.find((t) => t.key === "user")!;
  const column = (t: TableSpec, field: string) => t.columns.find((c) => c.field === field)?.name ?? field;
  const uid = column(user, "id");
  const references = refTablesOf(specs);
  const all = (query: string, ...params: unknown[]) => sql.exec(query, ...params).toArray();
  sql.exec(`CREATE TABLE ${REGISTERED} (shard INTEGER NOT NULL, user TEXT NOT NULL, PRIMARY KEY (shard, user))`);
  sql.exec(`CREATE TABLE ${GONE} (user TEXT PRIMARY KEY)`);
  sql.exec(`CREATE TRIGGER ${GONE} AFTER DELETE ON ${q(user.name)} BEGIN INSERT OR IGNORE INTO ${GONE} VALUES (OLD.${q(uid)}); DELETE FROM ${REGISTERED} WHERE user = OLD.${q(uid)}; END`);

  let imported: ReturnType<typeof importPlaceKey> | undefined;
  const placeKey = () => (imported ??= importPlaceKey(PLACE_KEY));
  const dirOf = async (kind: string, key: string) => (await place(await placeKey(), `${kind}:${key}`)) % n;
  /** The shard of a row: its owner's (§2.3), else its id's. */
  const homeOf = (t: TableSpec, row: Row): number => {
    const bucket = ownerBucket(t.key, Object.fromEntries(t.columns.map((c) => [c.field, row[c.name]])));
    return bucket === undefined ? shardOf(row[column(t, "id")], n) : bucket % n;
  };
  const holder = (kind: string, key: string): { home: number; owner: string } | undefined => {
    for (const spec of keys.filter((k) => k.kind === kind)) {
      const row = all(`SELECT * FROM ${q(spec.table)} WHERE ${spec.columns.map((c) => `${q(c)} = ?`).join(" AND ")} LIMIT 1`, ...key.split("\u001f"))[0];
      const owner = row && keyOf(spec, row) === key ? ownerOf(spec, row) : null;
      if (owner !== null) return { home: shardOf(owner, n), owner };
    }
    return undefined;
  };
  /** Outside the async context of the shard that asks, as another object is. */
  const elsewhere = AsyncLocalStorage.snapshot();
  /** The rows of the models that each shard keeps its own of (`LOCAL_MODELS`), by id: the shard that wrote each. */
  const wrote = new Map<unknown, number>();

  const make = (self: number): TestShard => {
    /** Whether a row of this shard's names the user, so that it has the user's copy (§6.3). */
    const names = (userId: string) => references.some((r) => all(`SELECT * FROM ${q(r.table)} WHERE ${q(r.col)} = ?`, userId).some((row) => homeOf(specs.find((t) => t.key === r.key)!, row) === self));
    const register = (userId: string) => {
      if (all(`SELECT 1 FROM ${GONE} WHERE user = ?`, userId).length) throw userGone();
      if (!all(`SELECT 1 FROM ${q(user.name)} WHERE ${q(uid)} = ?`, userId).length) throw userUnknown(userId);
      sql.exec(`INSERT OR REPLACE INTO ${REGISTERED} VALUES (?, ?)`, self, userId);
    };
    /** The keys that the running request reserved. */
    const reserved = new AsyncLocalStorage<Set<string>>();
    const nameOf = (kind: string, key: string) => `${kind}\0${key}`;
    const scoped = <R>(fn: () => Promise<R>): Promise<R> => (reserved.getStore() ? fn() : reserved.run(new Set(), fn));

    const router = createRouter({
      n,
      self,
      placeKey,
      sql,
      keys: () => keys,
      holder,
      untimed: true,
      remote: (shard, op) =>
        elsewhere(async () => {
          await start(shard);
          return structuredClone(await routers.get(shard)!.serve(structuredClone(op)));
        }),
      reserve: (wanted, fn) =>
        scoped(() => {
          for (const { kind, key } of wanted) reserved.getStore()!.add(nameOf(kind, key));
          return fn();
        }),
      reserved: (kind, key) => reserved.getStore()?.has(nameOf(kind, key)) ?? false,
      scoped,
      refAdd: async (userId) => register(userId),
      refs: {
        registered: (userId) => names(userId) || all(`SELECT 1 FROM ${REGISTERED} WHERE shard = ? AND user = ?`, self, userId).length > 0,
        registerHere: register,
        copied: (ids) => new Map(ids.filter(names).flatMap((id) => all(`SELECT ${COPY_FIELDS.map((f) => q(column(user, f))).join(", ")} FROM ${q(user.name)} WHERE ${q(uid)} = ?`, id).map((row) => [id, row] as const))),
      },
      mirror: {
        rows: (kind, userId) => {
          const [rows, parents, on] = kind === "m" ? [member, org, "organizationId"] : [tm, team, "teamId"];
          if (!rows || !parents) return [];
          const list = (cols: string[]) => cols.map(q).join(", ");
          const parent = column(rows.spec, on);
          return all(`SELECT *, ${q(parent)} AS "ember_test_parent" FROM ${q(rows.spec.name)} WHERE ${q(column(rows.spec, "userId"))} = ? ORDER BY ${q(column(rows.spec, "createdAt"))}, ${q(column(rows.spec, "id"))}`, userId).map((row) => ({
            row: Object.fromEntries(rows.cols.map((c) => [c, row[c]])),
            joined: all(`SELECT ${list(parents.cols)} FROM ${q(parents.spec.name)} WHERE ${q(column(parents.spec, "id"))} = ?`, row.ember_test_parent)[0] ?? null,
          }));
        },
        shown: (v) => v,
      },
      deleteUser: async (userId) => ownDeleteUser((await start(self)).internalAdapter)!(userId),
    });
    routers.set(self, router);

    const placement = createPlacement({ n, self, placeKey, pin: router.pin, refAdd: router.refAdd, deleteUser: router.deleteUser });

    /** `inner` on this shard's rows only, with what the triggers of an Auth shard's tables refuse. */
    const own = (inner: InnerAdapter): InnerAdapter => {
      const mine = (t: TableSpec, args: OpArgs): OpArgs => {
        const id = column(t, "id");
        const named = args.where?.find((c) => c.field === id && (c.operator ?? "eq") === "eq" && c.connector !== "OR")?.value;
        const has = LOCAL_MODELS.has(t.key) ? (row: Row) => (wrote.get(row[id]) ?? (row[id] === named ? shardOf(named, n) : undefined)) === self : (row: Row) => homeOf(t, row) === self;
        const value = all(`SELECT * FROM ${q(t.name)}`).filter(has).map((row) => row[id]);
        return { ...args, where: [...(args.where ?? []), { field: id, value, operator: "in", connector: "AND" }] };
      };
      const checked = async (t: TableSpec, op: AdapterOp, args: OpArgs): Promise<void> => {
        const set = (args.update ?? args.set) as Row | undefined;
        if (!set) return;
        const reference = t.key === "user" ? "id" : ORG_USER_REFS[t.key];
        const col = reference && column(t, reference);
        if (col && set[col] !== undefined) {
          const rows = (await inner.findMany({ model: args.model, modelKey: args.modelKey, where: args.where })) as Row[];
          if ((op === "updateMany" ? rows : rows.slice(0, 1)).some((row) => row[col] !== toSqlValue(set[col]))) throw new Error(REF_CHANGED);
        }
        const key = op === "incrementOne" ? keys.find((k) => k.table === t.name && k.columns.some((c) => set[c] !== undefined && set[c] !== null)) : undefined;
        if (key) throw new Error(`AuthDirectory: ${key.kind} set without a grant of its own request`);
      };
      return Object.fromEntries(
        (Object.entries(inner) as Array<[AdapterOp, InnerAdapter[AdapterOp]]>).map(([op, run]) => [
          op,
          async (args: OpArgs) => {
            const t = specs.find((s) => s.name === args.model);
            if (!t) return run(args);
            if (op === "create") {
              const row = (await run(args)) as Row;
              if (LOCAL_MODELS.has(t.key)) wrote.set(row[column(t, "id")], self);
              const reference = ORG_USER_REFS[t.key];
              // The registration is used up by the row it let in.
              if (reference) sql.exec(`DELETE FROM ${REGISTERED} WHERE shard = ? AND user = ?`, self, row[column(t, reference)]);
              return row;
            }
            // One that touches one row, and names none, touches none.
            if ((op === "update" || op === "delete") && !args.where?.length) return run(args);
            const visible = mine(t, args);
            await checked(t, op, visible);
            return run(visible);
          },
        ]),
      ) as InnerAdapter;
    };

    /** The directory's `prepareWrite` (`shards/reservations.ts`), as far as the rows tell: a key is reserved at its own shard, and is one owner's. */
    const prepareWrite = async (table: string, row: Row, prev?: Row, o?: { inTransaction?: boolean }): Promise<null> => {
      const changed = (spec: KeySpec) => !prev || keyOf(spec, prev) !== keyOf(spec, row) || (!!spec.owner && ownerOf(spec, prev) !== ownerOf(spec, row));
      for (const spec of keys.filter((k) => k.table === table && changed(k))) {
        const [key, owner] = [keyOf(spec, row), ownerOf(spec, row)];
        if (key === null) continue;
        if (owner === null) throw notRoutable(`a ${spec.kind} written without its ${spec.owner ?? "row id"}`);
        const held = holder(spec.kind, key);
        if (spec.owner && held?.home === self && held.owner === owner) continue;
        const dir = await dirOf(spec.kind, key);
        if (dir !== self && !reserved.getStore()?.has(nameOf(spec.kind, key))) {
          throw (o?.inTransaction ? router.needReservation(spec.kind, key, owner) : null) ?? notRoutable(`a ${spec.kind} set on Auth shard ${self} needs its reservation at shard ${dir} before the transaction`);
        }
        if (held && held.owner !== owner) throw new KeyTaken(spec.kind, key);
      }
      return null;
    };

    /** As the Auth DO's: one that failed fails for what the router recorded, whatever a hook made of it. */
    const request = async <R>(fn: () => Promise<R>, routed: { flow: string; command?: boolean }): Promise<R> => {
      const out = await router.inRequest(() => scoped(fn), routed);
      if ("error" in out) throw out.failure ?? out.error;
      return out.value;
    };
    return {
      placement,
      adapter: {
        placement,
        router: { ...router, wrap: (inner, of, inTransaction) => router.wrap(own(inner), of, inTransaction) },
        directory: { keyColumns: (table) => new Set(keys.filter((k) => k.table === table).flatMap((k) => [...k.columns, ...(k.owner ? [k.owner] : [])])), prepareWrite },
      },
      commands: {
        self,
        n,
        run: (fn) => request(fn, { flow: "an Auth command", command: true }),
        read: (fn) => request(fn, { flow: "ctx.authAdmin" }),
        carrying: placement.carrying,
        // `./test-commands.ts` gives a command to the shard that holds its key, and without the key.
        isDirOf: async () => true,
        namedBy: router.namedBy,
      },
    };
  };
  const routers = new Map<number, ReturnType<typeof createRouter>>();
  return { make, /** The shard that has the row of a directory key; undefined: no row has it. */ holder: (kind: string, key: string) => holder(kind, key)?.home };
}
