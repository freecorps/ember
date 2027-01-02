// One-shot native points on fixed intervals or the first owner (#225). Both ends require
// independently authorized inputs. The string on the request grants no access.
import { AppError, EmberError, errorInfo, rangeRefusal, type RangeRefusal, sendableError, type WireError, checkAnswer, checkInitialPoint, flattenFunctions, queryRootStorage, rangeQueryPoint,
  type CreateEngineOptions, type CreationJournal, type Identity, type RangeRoute } from "@freecorps/ember-server";
import { FixedInstallations, FixedRanges, checkFixedOwner } from "./range-fixed.ts";
import { rangeIdentityId } from "./identity.ts";
import { publicationsFor, checkPublishedOwner, type RangePublications } from "./range-owner.ts";
import { runOnRange, type RangeAnswer, type RangeCaller } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";
import { parse, stringify } from "./wire.ts";

type Input = Readonly<{ shard: string; generation: number; fn: string; args: string; time: number }>;
export type RangeQueryRequest = Input & Readonly<{ identity: string; publication?: string }>;
type Send = (name: string, route: RangeRoute, request: RangeQueryRequest) => Promise<RangeAnswer<string>>;

export type OperationFailure = { ok: false } & (
  | { code: "RangeRefused"; refusal: RangeRefusal }
  | { code: "QueryError" | "MutationError"; error: WireError }
);

// Only after peer admission. Let the guarded turn unwind before copying
// data. A refused mutation must roll back the effect and the outcome.
export function rangeReply<T>(run: () => RangeAnswer<T>, code: "QueryError" | "MutationError", fn: string): RangeAnswer<T> | OperationFailure {
  try {
    return run();
  } catch (e) {
    const refusal = rangeRefusal(e);
    if (refusal) return { ok: false, code: "RangeRefused", refusal };
    if (!(e instanceof AppError)) throw e;
    return { ok: false, code, error: sendableError(errorInfo(e), fn) };
  }
}

export class RangeOperationError extends EmberError<RangeRefusal["code"]> {
  constructor({ code, operation }: RangeRefusal) {
    const valid = code === "SplitSql"
      ? operation === "ctx.db.sql" || operation === "ctx.sql.exec" || operation === "ctx.sql.transaction"
      : code === "RangeCoordinatorRequired" && (operation === "scan" || operation === "aggregate" || operation === "nonlocal id");
    if (!valid) throw new Error("Invalid range operation refusal");
    super(code, code === "SplitSql" ? `${operation} is unavailable on a split shard`
      : "Static range refused " + operation, { operation });
  }
}

// Only the explicit owner reply can produce this exception in the Worker.
// Application codes such as WrongRange never participate in routing.
export class RangeAppError extends AppError {
  constructor(error: WireError) {
    if (error.kind !== "app" || typeof error.code !== "string" || typeof error.message !== "string")
      throw new Error("Invalid range application error");
    super(error.code, error.message, error.data, error.status);
  }
}

export function rangeRootQuery(config: Pick<CreateEngineOptions, "schema" | "functions" | "limits">, fn: string,
  publication?: CreationJournal | RangePublications | FixedInstallations) {
  if (publication instanceof FixedInstallations && publication.plan.config !== config) throw new Error("Wrong fixed range plan");
  const publications = publication === undefined || publication instanceof FixedInstallations
    ? publication : publicationsFor(publication, config.schema.manifest.version);
  const registry = flattenFunctions(config.functions);
  const query = registry.get(fn);
  if (query?.type !== "query" || query.visibility !== "public" || fn.startsWith("@"))
    throw new Error("Expected a public root query");
  const app = { schema: config.schema, functions: Object.fromEntries(registry),
    ...(config.limits && { limits: config.limits }) };
  const mode = publications instanceof FixedInstallations ? publications.points : publications ? "single-v1" : "native-roots";
  const locate = rangeQueryPoint(app.schema, fn, query.args, mode);
  function decode(request: Input) {
    const binding = publications?.get(request.shard, request.generation);
    if (request.fn !== fn || typeof request.args !== "string" || !Number.isSafeInteger(request.time) ||
        !Number.isSafeInteger(request.generation) || request.generation < 1)
      throw new Error("Invalid range query");
    const args = parse(request.args);
    const point = locate(args, request.shard);
    if (!point) throw new EmberError("bad_request", mode === "native-roots" ? "Expected a native root point" : "Expected a native group point");
    return { args, point, token: point.token, binding };
  }

  return {
    access: { args: query.args, shard: query.shard, sensitive: false },
    async dispatch(router: RangeCaller, input: Input, identity: Identity | null, send: Send) {
      if (Object.hasOwn(input, "publication")) throw new Error("Unexpected publication in query input");
      const snapshot = Object.freeze({ ...input, identity: rangeIdentityId(structuredClone(identity)) });
      const { token, binding } = decode(snapshot);
      const request = binding ? Object.freeze({ ...snapshot, publication: binding.stamp }) : snapshot;
      return router.call(request.shard, token, request.args, (name, route, bytes) => {
        if (route.shard !== request.shard || route.generation !== request.generation || bytes !== request.args)
          throw new Error("Range query changed during routing");
        binding?.route(route);
        return send(name, route, request);
      });
    },

    receive(db: DoSqlDriver, name: string | undefined, target: RangeRoute,
      input: RangeQueryRequest, verified: Identity | null): RangeAnswer<string> {
      const route = { ...target }, request = { ...input }, identity = structuredClone(verified);
      const { token, args, point, binding } = decode(request);
      const { pin, stamp } = binding ?? {};
      binding?.route(route);
      if (request.publication !== stamp || route.shard !== request.shard || route.generation !== request.generation ||
          route.token !== token || request.identity !== rangeIdentityId(identity))
        throw new Error("Mismatched range query");
      // A missing row can still have an application answer. Run authorization
      // and the handler inside admission even when that answer will be null.
      return runOnRange(db, name, route, () => {
        if (binding instanceof FixedRanges) checkFixedOwner(db, binding);
        if (pin) {
          checkPublishedOwner(db, pin, null);
          checkInitialPoint(db, app.schema.manifest, point, token);
        }
        if (mode === "fixed-groups") checkInitialPoint(db, app.schema.manifest, point, token, route);
        const value = queryRootStorage({ ...app, driver: db }, route, request.time, fn, args, identity,
          mode === "native-roots" ? undefined : mode);
        checkAnswer(fn, value);
        return stringify(value);
      });
    },
  };
}
