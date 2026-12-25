/**
 * `ember.shards` > 1 in a test (`./test-commands.ts`, #242): one database stands for the N Auth shards. The ids carry their
 * shard's tag, and what a command or a read of the app may not do across shards is refused by the router's own rules
 * (`shards/router.ts`: `classify`, `movesRow`, `mirrorRefuses`). What several shards do together has no counterpart here:
 * a read that production answers from more than one of them reads the one database.
 */
import type { BetterAuthOptions } from "better-auth";
import type { DOSqliteAdapterConfig } from "./adapter.ts";
import type { CommandApplierDeps } from "./commands.ts";
import { ORG_USER_REFS, tableSpecs, type SqlLike } from "./ddl.ts";
import { AUTH_BUCKETS, importPlaceKey, notRoutable, shardOf, taggedRandom } from "./routing.ts";
import { keyOf, keySpecsOf } from "./shards/directory.ts";
import { createPlacement, ownerBucket, type ShardHooks } from "./shards/placement.ts";
import { userUnknown } from "./shards/refs.ts";
import { type AdapterOp, classify, commandWritesAway, type FieldNames, type InnerAdapter, isRemoteRead, mirrorRefuses, movesRow, type OpArgs, readNamedBy } from "./shards/router.ts";

const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;
/** Where a new root's row goes is a matter of this key: nothing here is secret. */
const PLACE_KEY = "e7".repeat(32);

/** The id of a row that the test writes, by its logical fields: with its owner's tag, or, a user's or an organization's, that of any shard. */
export const taggedId = (model: string, row: Record<string, unknown>): string => taggedRandom(ownerBucket(model, row) ?? Math.floor(Math.random() * AUTH_BUCKETS));

export function testShards(o: { n: number; sql: SqlLike; options: BetterAuthOptions }) {
  const { n, sql } = o;
  const specs = tableSpecs(o.options);
  const keys = keySpecsOf(specs);
  const users = specs.find((t) => t.key === "user")!.name;
  /** The shard that the call which runs now was sent to: calls go one at a time. */
  let self = 0;
  /** What the router refused in that call, whatever a hook made of it. */
  let refused: Error | undefined;
  let names: FieldNames | undefined;
  let imported: ReturnType<typeof importPlaceKey> | undefined;
  const placement: ShardHooks = createPlacement({
    n,
    get self() {
      return self;
    },
    placeKey: () => (imported ??= importPlaceKey(PLACE_KEY)),
  });
  /** The shard of the row that has a directory key; undefined: no row has it. */
  const holder = (kind: string, key: string): number | undefined => {
    for (const spec of keys.filter((k) => k.kind === kind)) {
      const row = sql.exec(`SELECT * FROM ${q(spec.table)} WHERE ${spec.columns.map((c) => `${q(c)} = ?`).join(" AND ")} LIMIT 1`, ...key.split("\u001f")).toArray()[0];
      if (row && keyOf(spec, row) === key) return shardOf(row[spec.owner ?? "id"], n);
    }
    return undefined;
  };
  const refuse = (why: string): Error => (refused = notRoutable(why));

  const check = (op: AdapterOp, args: OpArgs, of: FieldNames): void => {
    const model = args.modelKey ?? args.model;
    const write = !isRemoteRead(op);
    if (op === "update" || op === "updateMany") {
      const why = movesRow(n, self, op, model, args, of);
      if (why !== undefined) throw refuse(why);
    }
    const to = classify(n, op, args, of, keys);
    if (to.t === "refused") throw refuse(to.why);
    if (to.t === "local" && to.byApiKey) throw refuse(`${op} ${model} by its key: a hash names no Auth shard (§8)`);
    const mirror = to.t === "shard" && to.field === "mirror:userId";
    const why = mirror && !write ? mirrorRefuses(op, model, args, of) : undefined;
    if (why !== undefined) throw refuse(why);
    if (!write) return;
    if (mirror) throw refuse(`${op} ${model} where userId: the membership mirror answers reads only (§6.4)`);
    const at = to.t === "shard" ? [to.shard] : to.t === "split" ? [...to.parts.keys()] : to.t === "directory" ? [holder(to.kind, to.key) ?? self] : [self];
    const away = at.find((k) => k !== self);
    if (away !== undefined) throw refuse(commandWritesAway(`${op} ${model} on Auth shard ${away} inside a transaction`));
    // The reference that the shards' tables do not have (`ddl.ts`), so that the user it names may still be on its way.
    const user = Object.hasOwn(ORG_USER_REFS, model) ? ((args.data ?? args.update) as Record<string, unknown> | undefined)?.[of.physical(model, ORG_USER_REFS[model]!)] : undefined;
    if (user !== undefined && user !== null && !sql.exec(`SELECT 1 FROM ${q(users)} WHERE "id" = ?`, user).toArray().length) throw userUnknown(String(user));
  };

  /** Runs one call as Auth shard `shard`. */
  const as = <R>(shard: number, fn: () => Promise<R>): Promise<R> => {
    self = shard;
    return fn();
  };
  /** Runs one command or read. */
  const request = <R>(fn: () => Promise<R>): Promise<R> => {
    refused = undefined;
    return fn();
  };

  return {
    as,
    /** The Auth shard that holds the row of a directory key, where production asks the key's directory shard. */
    holder,
    placement,
    router: {
      wrap(inner, of) {
        names = of;
        return Object.fromEntries(
          Object.entries(inner).map(([op, run]) => [
            op,
            async (args: OpArgs) => {
              check(op as AdapterOp, args, of);
              return run(args);
            },
          ]),
        ) as InnerAdapter;
      },
      // The transaction does not commit past a refusal that a hook swallowed.
      transaction: (run) =>
        run(() => {
          if (refused) throw refused as Error;
        }),
    } satisfies NonNullable<DOSqliteAdapterConfig["router"]>,
    commands: {
      get self() {
        return self;
      },
      n,
      run: (fn) => request(fn),
      read: (fn) => request(fn),
      carrying: placement.carrying,
      // `./test-commands.ts` gives a command to the shard that holds its key, and without the key.
      isDirOf: async () => true,
      namedBy: (model) => readNamedBy(model, names!, keys),
    } satisfies NonNullable<CommandApplierDeps["shards"]>,
  };
}
