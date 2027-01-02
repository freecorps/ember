// Internal static dispatch after logical authorization. The deployment supplies
// the frozen placement rule on each side. Never use an id hint for a mutation.
import { rangeArguments, type RangePrior, type RangeRoute } from "@freecorps/ember-server";
import { directRangeMutation } from "./range-outcomes.ts";
import type { RangeAnswer, RangeRouter } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";
import { parse } from "./wire.ts";

export type RangeInvocation = Readonly<{
  shard: string; generation: number; fn: string; args: string;
  identity: string; clientId: string; mid: string; time: number; seed: number;
}>;
type Answer = RangeAnswer<string | null>;
type Send = (name: string, route: RangeRoute, request: RangeInvocation) => Promise<Answer>;
type Turn = {
  local(point: { table: string; id: string } | null): boolean;
  apply(args: unknown, request: RangeInvocation): string;
};

export function rangeDispatch(...definition: Parameters<typeof rangeArguments>) {
  const locate = rangeArguments(...definition);
  const decode = (request: RangeInvocation) => {
    if (request.fn !== definition[1] || typeof request.args !== "string" ||
        !Number.isSafeInteger(request.generation) || request.generation < 1 ||
        typeof request.identity !== "string" || typeof request.clientId !== "string" || typeof request.mid !== "string" ||
        !Number.isSafeInteger(request.time) || !Number.isSafeInteger(request.seed))
      throw new Error("Invalid range invocation");
    const args = parse(request.args);
    const placement = locate(args, request);
    if (!placement.ok || placement.token === null) throw new Error("Invalid range mutation arguments");
    return { args, point: placement.point, token: placement.token };
  };

  return {
    async dispatch(router: RangeRouter, input: RangeInvocation, send: Send): Promise<Answer> {
      // Snapshot before awaiting even a warm cache. Every field is a primitive.
      const request = Object.freeze({ ...input });
      const { token } = decode(request);
      return router.call<string | null>(request.shard, token, request.args, (name, route, bytes) => {
        if (bytes !== request.args || route.shard !== request.shard || route.generation !== request.generation)
          throw new Error("Range invocation changed during routing");
        return send(name, route, request);
      });
    },

    receive(db: DoSqlDriver, name: string | undefined, route: RangeRoute, request: RangeInvocation,
      prior: RangePrior, turn: Turn, clock: () => number = Date.now): Answer {
      // The receiver has its own decoded copy. A mismatch is final, never a reason to reroute.
      if (route.shard !== request.shard || route.generation !== request.generation) return { ok: true, value: null };
      const { args, point, token } = decode(request);
      return directRangeMutation(db, name, route, { ...request, token }, prior, {
        local: () => turn.local(point),
        apply: () => turn.apply(args, request),
      }, clock);
    },
  };
}
