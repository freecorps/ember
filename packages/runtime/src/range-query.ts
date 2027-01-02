// One-shot native root queries on fixed intervals (#225). Both ends require
// independently authorized inputs. The string on the request grants no access.
import { checkAnswer, creationJournal, flattenFunctions, queryRootStorage, rangeRootArguments,
  type CreateEngineOptions, type CreationJournal, type Identity, type RangeRoute } from "@freecorps/ember-server";
import { rangeIdentityId } from "./identity.ts";
import { checkPublishedOwner } from "./range-owner.ts";
import { runOnRange, type RangeAnswer, type RangeRouter } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";
import { parse, stringify } from "./wire.ts";

type Input = Readonly<{ shard: string; generation: number; fn: string; args: string; time: number }>;
export type RangeQueryRequest = Input & Readonly<{ identity: string; publication?: string }>;
type Send = (name: string, route: RangeRoute, request: RangeQueryRequest) => Promise<RangeAnswer<string>>;

export function rangeRootQuery(config: Pick<CreateEngineOptions, "schema" | "functions" | "limits">, fn: string,
  publication?: CreationJournal) {
  const pin = publication === undefined ? undefined : creationJournal(publication);
  if (pin && (pin.phase !== "published" || pin.schema !== config.schema.manifest.version))
    throw new Error("Expected a published range for this schema");
  const stamp = pin && JSON.stringify(pin);
  function checkRoute(route: RangeRoute) {
    if (pin && (route.shard !== pin.shard || route.generation !== 1 || route.version !== 1 ||
        route.owner !== 1 || route.epoch !== 1 || route.lo !== 0 || route.hi !== 65536))
      throw new Error("Expected the initial range route");
  }
  const registry = flattenFunctions(config.functions);
  const query = registry.get(fn);
  if (query?.type !== "query" || query.visibility !== "public" || fn.startsWith("@"))
    throw new Error("Expected a public root query");
  const app = { schema: config.schema, functions: Object.fromEntries(registry),
    ...(config.limits && { limits: config.limits }) };
  const locate = rangeRootArguments(app.schema, fn, query.args);
  function decode(request: Input) {
    if (pin && (request.shard !== pin.shard || request.generation !== 1))
      throw new Error("Wrong published range scope");
    if (request.fn !== fn || typeof request.args !== "string" || !Number.isSafeInteger(request.time) ||
        !Number.isSafeInteger(request.generation) || request.generation < 1)
      throw new Error("Invalid range query");
    const args = parse(request.args);
    const token = locate(args, request.shard);
    if (token === null) throw new Error("Expected a native root point");
    return { args, token };
  }

  return {
    async dispatch(router: RangeRouter, input: Input, identity: Identity | null, send: Send) {
      if (Object.hasOwn(input, "publication")) throw new Error("Unexpected publication in query input");
      const request = Object.freeze({ ...input, identity: rangeIdentityId(structuredClone(identity)),
        ...(stamp !== undefined && { publication: stamp }) });
      const { token } = decode(request);
      return router.call(request.shard, token, request.args, (name, route, bytes) => {
        if (route.shard !== request.shard || route.generation !== request.generation || bytes !== request.args)
          throw new Error("Range query changed during routing");
        checkRoute(route);
        return send(name, route, request);
      });
    },

    receive(db: DoSqlDriver, name: string | undefined, target: RangeRoute,
      input: RangeQueryRequest, verified: Identity | null): RangeAnswer<string> {
      const route = { ...target }, request = { ...input }, identity = structuredClone(verified);
      const { token, args } = decode(request);
      checkRoute(route);
      if (request.publication !== stamp || route.shard !== request.shard || route.generation !== request.generation ||
          route.token !== token || request.identity !== rangeIdentityId(identity))
        throw new Error("Mismatched range query");
      // A missing row can still have an application answer. Run authorization
      // and the handler inside admission even when that answer will be null.
      return runOnRange(db, name, route, () => {
        if (pin) checkPublishedOwner(db, pin);
        const value = queryRootStorage({ ...app, driver: db }, route, request.time, fn, args, identity, pin?.plan);
        checkAnswer(fn, value);
        return stringify(value);
      });
    },
  };
}
