// Internal static dispatch after logical authorization. The deployment supplies
// the frozen placement rule on each side. Never use an id hint for a mutation.
import { EmberError, frozenRangeMarker, mutationHome, rangeArguments, verifyRangeHistory, type FrozenRange, type FrozenReply, type RangeRoute } from "@freecorps/ember-server";
import { directRangeMutation } from "./range-outcomes.ts";
import type { RangeAnswer, RangeCaller } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";
import { isPlainObject } from "./protocol.ts";
import { parse } from "./wire.ts";

export type RangeInvocation = Readonly<{
  shard: string; generation: number; fn: string; args: string;
  identity: string; clientId: string; mid: string; time: number; seed: number;
}>;
type Answer = RangeAnswer<string | null>;
type Send = (name: string, route: RangeRoute, request: RangeInvocation, history: "fresh" | FrozenReply) => Promise<Answer>;
type Lookup = (pin: FrozenRange, token: number, request: RangeInvocation) => Promise<FrozenReply | null>;
const refuse = Object.freeze({ ok: true, value: null } as const);
type Turn = {
  admit?(args: unknown): void;
  local(point: { table: string; id: string } | null): boolean;
  apply(args: unknown, request: RangeInvocation): string;
};

export function rangeDispatch(activation: "fresh" | FrozenRange, ...definition: Parameters<typeof rangeArguments>) {
  const source = activation === "fresh" ? activation : Object.freeze({ ...activation });
  if (source !== "fresh") frozenRangeMarker(source);
  const locate = rangeArguments(...definition);
  const decode = (request: RangeInvocation) => {
    if (request.fn !== definition[1] || typeof request.args !== "string" ||
        !Number.isSafeInteger(request.generation) || request.generation < 1 ||
        typeof request.identity !== "string" || typeof request.clientId !== "string" || typeof request.mid !== "string" ||
        !Number.isSafeInteger(request.time) || !Number.isSafeInteger(request.seed))
      throw new Error("Invalid range invocation");
    const args = parse(request.args);
    const placement = locate(args, request);
    if (placement.ok && placement.token !== null)
      return { args, point: placement.point, token: placement.token, mode: "normal" } as const;
    // A socket can have a stored rejection for a well-formed frame whose
    // arguments failed validation. Never select an id from a partial match.
    if (source === "fresh" || !isPlainObject(args)) throw new EmberError("bad_request", "Invalid range mutation arguments");
    const token = mutationHome(request.shard, request.identity, request.clientId, request.mid);
    return { args, point: null, token, mode: "replayOnly" } as const;
  };

  return {
    async dispatch(router: RangeCaller, input: RangeInvocation, send: Send, lookup?: Lookup): Promise<Answer> {
      // Snapshot before awaiting even a warm cache. Every field is a primitive.
      const request = Object.freeze({ ...input });
      const { token, mode } = decode(request);
      // A frozen set cannot gain a result. Keep this evidence through a map refresh.
      let history: "fresh" | FrozenReply = "fresh";
      if (source !== "fresh") {
        if (!lookup || source.shard !== request.shard || source.generation !== request.generation) return refuse;
        const reply = await lookup(source, token, request);
        const verified = verifyRangeHistory(source, { shard: request.shard, generation: request.generation, token }, request, reply, mode);
        if (!verified || verified === "fresh") return refuse;
        history = Object.freeze(verified);
      }
      return router.call<string | null>(request.shard, token, request.args, (name, route, bytes) => {
        if (bytes !== request.args || route.shard !== request.shard || route.generation !== request.generation)
          throw new Error("Range invocation changed during routing");
        return send(name, route, request, history);
      });
    },

    receive(db: DoSqlDriver, name: string | undefined, target: RangeRoute, input: RangeInvocation,
      history: "fresh" | FrozenReply | null, turn: Turn, clock: () => number = Date.now): Answer {
      // The receiver has its own decoded copy. A mismatch is final, never a reason to reroute.
      const request = { ...input }, route = { ...target };
      if (route.shard !== request.shard || route.generation !== request.generation) return refuse;
      const { args, point, token, mode } = decode(request);
      const prior = verifyRangeHistory(source, { ...route, token }, request, history, mode);
      if (!prior) return refuse;
      return directRangeMutation(db, name, route, { ...request, token }, prior, {
        admit: () => turn.admit?.(args),
        local: () => turn.local(point),
        apply: () => turn.apply(args, request),
      }, clock);
    },
  };
}
