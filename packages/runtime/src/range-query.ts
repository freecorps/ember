// One-shot native root queries on fixed intervals (#225). Both ends require
// independently authorized inputs. The string on the request grants no access.
import { checkAnswer, flattenFunctions, queryRootStorage, rangeRootArguments,
  type CreateEngineOptions, type CreationJournal, type Identity, type RangeRoute } from "@freecorps/ember-server";
import { rangeIdentityId } from "./identity.ts";
import { bindPublication, checkPublishedOwner } from "./range-owner.ts";
import { runOnRange, type RangeAnswer, type RangeRouter } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";
import { parse, stringify } from "./wire.ts";

type Input = Readonly<{ shard: string; generation: number; fn: string; args: string; time: number }>;
export type RangeQueryRequest = Input & Readonly<{ identity: string; publication?: string }>;
type Send = (name: string, route: RangeRoute, request: RangeQueryRequest) => Promise<RangeAnswer<string>>;

export function rangeRootQuery(config: Pick<CreateEngineOptions, "schema" | "functions" | "limits">, fn: string,
  publication?: CreationJournal) {
  const binding = publication === undefined ? undefined : bindPublication(publication, config.schema.manifest.version);
  const { pin, stamp } = binding ?? {};
  const registry = flattenFunctions(config.functions);
  const query = registry.get(fn);
  if (query?.type !== "query" || query.visibility !== "public" || fn.startsWith("@"))
    throw new Error("Expected a public root query");
  const app = { schema: config.schema, functions: Object.fromEntries(registry),
    ...(config.limits && { limits: config.limits }) };
  const locate = rangeRootArguments(app.schema, fn, query.args);
  function decode(request: Input) {
    binding?.scope(request);
    if (request.fn !== fn || typeof request.args !== "string" || !Number.isSafeInteger(request.time) ||
        !Number.isSafeInteger(request.generation) || request.generation < 1)
      throw new Error("Invalid range query");
    const args = parse(request.args);
    const token = locate(args, request.shard);
    if (token === null) throw new Error("Expected a native root point");
    return { args, token };
  }

  return {
    access: { args: query.args, shard: query.shard, sensitive: false },
    async dispatch(router: RangeRouter, input: Input, identity: Identity | null, send: Send) {
      if (Object.hasOwn(input, "publication")) throw new Error("Unexpected publication in query input");
      const request = Object.freeze({ ...input, identity: rangeIdentityId(structuredClone(identity)),
        ...(stamp !== undefined && { publication: stamp }) });
      const { token } = decode(request);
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
      const { token, args } = decode(request);
      binding?.route(route);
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
