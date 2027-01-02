// Internal fresh single-v1 root mutations. Both peers have already admitted
// the logical call and installed its publication from trusted configuration.
import { checkShard, flattenFunctions, mutateRootStorage, type CreationJournal,
  type CreateEngineOptions, type Identity, type RangeRoute } from "@freecorps/ember-server";
import { withDefaults } from "@freecorps/ember-values";
import { identityKey } from "./config.ts";
import { rangeIdentityId } from "./identity.ts";
import { rangeDispatch, type RangeInvocation } from "./range-dispatch.ts";
import { bindPublication, checkPublishedOwner } from "./range-owner.ts";
import type { RangeAnswer, RangeRouter } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

type Input = Omit<RangeInvocation, "identity">;
export type PublishedMutation = Readonly<{ op: RangeInvocation; publication: string; actor: string }>;
type Send = (name: string, route: RangeRoute, request: PublishedMutation) => Promise<RangeAnswer<string | null>>;

// Preserve the existing dedup tuple only where its encoding is unambiguous.
// No signed-in principal can share the anonymous store or an issuer boundary.
function principal(identity: Identity | null) {
  const key = identityKey(identity);
  if (identity && (key === "anon" || identity.issuer === "" || identity.subject.includes("|") || identity.issuer?.includes("|")))
    throw new Error("Ambiguous range mutation identity");
  return key;
}

export function rangeRootMutation(config: Pick<CreateEngineOptions, "schema" | "functions" | "limits" | "triggers" | "maxIdAgeMs">,
  fn: string, publication: CreationJournal) {
  const binding = bindPublication(publication, config.schema.manifest.version);
  const registry = flattenFunctions(config.functions);
  const mutation = registry.get(fn);
  if (mutation?.type !== "mutation" || mutation.visibility !== "public" || fn.startsWith("@") || mutation.e2ee)
    throw new Error("Expected a public root mutation");
  const app = { schema: config.schema, functions: Object.fromEntries(registry),
    ...(config.triggers && { triggers: config.triggers }),
    ...(config.maxIdAgeMs !== undefined && { maxIdAgeMs: config.maxIdAgeMs }),
    ...(config.limits && { limits: config.limits }) };
  const calls = rangeDispatch("fresh", app.schema, fn, mutation.args, "native-roots");

  return {
    async dispatch(router: RangeRouter, input: Input, verified: Identity | null, send: Send) {
      const identity = structuredClone(verified);
      const request = { ...input, identity: principal(identity) };
      binding.scope(request);
      const actor = rangeIdentityId(identity);
      return calls.dispatch(router, request, (name, route, op) => {
        binding.route(route);
        return send(name, route, Object.freeze({ op, actor, publication: binding.stamp }));
      });
    },

    receive(db: DoSqlDriver, name: string | undefined, target: RangeRoute, request: PublishedMutation,
      verified: Identity | null) {
      const route = { ...target }, op = { ...request.op }, identity = structuredClone(verified);
      binding.scope(op);
      binding.route(route);
      // A refreshed token may retry the same mid. Its current claims must
      // agree across this delivery, even when the stable dedup key matches.
      if (request.publication !== binding.stamp || op.identity !== principal(identity) ||
          request.actor !== rangeIdentityId(identity)) throw new Error("Mismatched published mutation");
      return calls.receive(db, name, route, op, "fresh", {
        admit(args) {
          checkPublishedOwner(db, binding.pin);
          const auth = checkShard(fn, mutation.shard, op.shard, withDefaults(mutation.args, args), { identity });
          if (auth?.identity?.operator) throw new Error("Static range refused operator");
        },
        // Every native root is local to the sole full-space owner.
        local: () => true,
        apply: args => mutateRootStorage({ ...app, driver: db }, op, args, identity),
      });
    },
  };
}
