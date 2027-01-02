// Fresh single-v1 or fixed intervals. Both peers independently admit
// the logical call and install the same trusted placement rules.
import { checkInitialPoint, checkShard, mutateRootStorage, type RangeMap, type CreationJournal,
  type Identity, type RangeRoute } from "@freecorps/ember-server";
import { withDefaults } from "@freecorps/ember-values";
import { identityKey } from "./config.ts";
import { rangeIdentityId } from "./identity.ts";
import { rangeDispatch, type RangeInvocation } from "./range-dispatch.ts";
import type { rangeMutationPlan } from "./range-placement.ts";
import { publicationsFor, checkPublishedOwner, RangePublications } from "./range-owner.ts";
import { FixedInstallations, checkFixedOwner } from "./range-fixed.ts";
import type { RangeAnswer, RangeCaller } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

type Input = Omit<RangeInvocation, "identity">;
export type PublishedMutation = Readonly<{ op: RangeInvocation; publication: string; placement: string; actor: string }>;
type Send = (name: string, route: RangeRoute, request: PublishedMutation) => Promise<RangeAnswer<string | null>>;

// Fresh tenants only. Every previously admitted key has at most one pipe.
// Keep it byte-for-byte for dedup and id-less homes. Frozen shards have no
// such invariant and must never infer a miss using this extended encoding.
function principal(identity: Identity | null) {
  if (identity === null) return identityKey(null);
  if (typeof identity?.subject !== "string" || (identity.issuer !== undefined && typeof identity.issuer !== "string"))
    throw new Error("Invalid range mutation principal");
  const key = identityKey(identity);
  const { issuer, subject } = identity;
  if (key === "anon" || issuer === "" || subject.includes("|") || issuer?.includes("|"))
    return "||" + JSON.stringify([issuer ?? null, subject]);
  return key;
}

type Plan = ReturnType<typeof rangeMutationPlan>;

export function rangeRootMutation(plan: Plan, fn: string, publication: CreationJournal | RangePublications | FixedInstallations) {
  if (publication instanceof FixedInstallations) {
    if (publication.plan !== plan) throw new Error("Wrong fixed range plan");
    return registered(plan, fn, publication, publication.clock);
  }
  return registered(plan, fn, publicationsFor(publication, plan.config.schema.manifest.version));
}

/** Internal fixture. Install the stamp alongside each durable binding before serving.
 * No automatic creation, publication, restore or change of cuts. */
export function rangeStaticMutations(plan: Plan, map: RangeMap, clock: () => number = Date.now) {
  const installed = new FixedInstallations(plan, map, clock);
  return { stamp: installed.single().stamp, bind: (fn: string) => rangeRootMutation(plan, fn, installed) };
}

function registered({ config, mutation: lookup, placement }: Plan, fn: string,
  publications: RangePublications | FixedInstallations, clock?: () => number) {
  const mutation = lookup(fn);
  if (!mutation) throw new Error("Expected a public root mutation");
  const app = { schema: config.schema, functions: config.functions,
    ...(config.triggers && { triggers: config.triggers }),
    ...(config.maxIdAgeMs !== undefined && { maxIdAgeMs: config.maxIdAgeMs }),
    ...(config.limits && { limits: config.limits }) };
  const calls = rangeDispatch("fresh", app.schema, fn, mutation.args,
    publications instanceof RangePublications ? "single-v1" : publications.points);

  return {
    access: { args: mutation.args, shard: mutation.shard, sensitive: mutation.sensitive === true },
    async dispatch(router: RangeCaller, input: Input, verified: Identity | null, send: Send) {
      const identity = structuredClone(verified);
      const request = { ...input, identity: principal(identity) };
      const binding = publications.get(request.shard, request.generation);
      const actor = rangeIdentityId(identity);
      return calls.dispatch(router, request, (name, route, op) => {
        binding.route(route);
        return send(name, route, Object.freeze({ op, actor, placement, publication: binding.stamp }));
      });
    },

    receive(db: DoSqlDriver, name: string | undefined, target: RangeRoute, request: PublishedMutation,
      verified: Identity | null) {
      const route = { ...target }, op = { ...request.op }, identity = structuredClone(verified);
      const binding = publications.get(op.shard, op.generation);
      binding.route(route);
      // A refreshed token may retry the same mid. Its current claims must
      // agree across this delivery, even when the stable dedup key matches.
      if (request.placement !== placement || request.publication !== binding.stamp || op.identity !== principal(identity) ||
          request.actor !== rangeIdentityId(identity)) throw new Error("Mismatched published mutation");
      return calls.receive(db, name, route, op, "fresh", {
        admit(args) {
          if (binding.pin) checkPublishedOwner(db, binding.pin, placement);
          else checkFixedOwner(db, binding);
          const auth = checkShard(fn, mutation.shard, op.shard, withDefaults(mutation.args, args), { identity });
          if (auth?.identity?.operator) throw new Error("Static range refused operator");
        },
        // Consult current placement only after a verified dedup miss.
        local(point) {
          if (binding.pin) {
            checkInitialPoint(db, app.schema.manifest, point, route.token);
          } else if (binding.mode === "groups") checkInitialPoint(db, app.schema.manifest, point, route.token, route);
          return true;
        },
        apply: args => mutateRootStorage({ ...app, driver: db }, op, args, identity,
          binding.pin ? undefined : { lo: route.lo, hi: route.hi, draws: 32768,
            ...(binding.mode === "groups" && { groups: true }) }),
      }, clock);
    },
  };
}
