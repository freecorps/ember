// Private, signed-in first-owner or fixed interval transport. Each peer gets its own installed
// publication set and admission hook. Never accept either from an RPC argument.
import { checkShard, claimShardOf, EmberError, sha256Hex, type AdmitShard, type CreationJournal, type Identity, type RangeMap, type RangeRoute } from "@freecorps/ember-server";
import { isPlainObject, withDefaults } from "@freecorps/ember-values";
import { addressOf, shardAdmission } from "./organizations.ts";
import { shardFromArg } from "./shard-name.ts";
import { FixedRanges } from "./range-fixed.ts";
import { parse } from "./wire.ts";
import { CREDENTIAL_CONTROL, type EmberEnv, type EmberAuthHook, type EmberAuthVerifyOptions } from "./config.ts";
import type { RangeInvocation } from "./range-dispatch.ts";
import { readPublishedRange } from "./range-journal.ts";
import { rangeRootMutation, type PublishedMutation } from "./range-mutation.ts";
import { rangeMutationPlan } from "./range-placement.ts";
import { preflightRangeOwner, RangePublications } from "./range-owner.ts";
import { rangeRootQuery, type RangeQueryRequest } from "./range-query.ts";
import { RangeRouter, type RangeAnswer } from "./ranges.ts";
import { checkedRangeName, rangeStub, type RangeNamespace, type RangeTarget } from "./stubs.ts";
import { guardAtBoot } from "./turn-guard.ts";
import { DoSqlDriver } from "./sql-driver.ts";

type Read = Omit<RangeQueryRequest, "identity" | "publication">;
type WorkerQuery = Omit<Read, "shard"> & { shard?: string };
type Write = Omit<RangeInvocation, "identity">;
type Access = Readonly<{ kind: "query" | "mutation"; fn: string; args: string; shard: string }>;
type Context = Pick<EmberAuthVerifyOptions, "client" | "waitUntil">;
type HttpContext = { request: Request; env: EmberEnv; ctx: ExecutionContext };
type Admission = {
  // Both peers verify. Only install a hook that can repeat a check without consuming another use.
  verifier: Pick<EmberAuthHook, "verify" | "commands">;
  admit(identity: Identity, access: Access): Promise<boolean>;
};
type Version = { codeVersion: string; publication: string };
export type RangeDelivery = { codeVersion: string; credential: string; route: RangeRoute } & (
  | { kind: "query"; request: RangeQueryRequest }
  | { kind: "mutation"; request: PublishedMutation }
);
export interface RangeInspector {
  inspectRange(): Promise<string>;
}
export interface RangePeer {
  publishedMap(expected: Version): Promise<RangeMap>;
  publishedCall(delivery: RangeDelivery): Promise<RangeAnswer<string | null>>;
}

type App = Parameters<typeof rangeMutationPlan>[0] & { app?: { admitShard?: AdmitShard } };
type Allowed = { queries: readonly string[]; mutations: readonly string[] };

export function rangeRpc(config: App, publication: CreationJournal | readonly CreationJournal[],
  codeVersion: string | null, allowed: Allowed, auth: Admission, now = Date.now) {
  const publications = new RangePublications(config.schema.manifest.version, publication);
  const plan = rangeMutationPlan(config);
  return transport(plan, publications, codeVersion, allowed, auth, now, config.app?.admitShard);
}

function openLocal(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget) {
  const name = checkedRangeName(namespace, state.id, target);
  const guard = guardAtBoot(state.storage.sql, state.id.toString());
  if (guard.stop) throw guard.stop;
  const db = new DoSqlDriver(state.storage);
  db.guard.known(guard.exists);
  return { name, db };
}

export function fixedRangeRpc(config: App, map: RangeMap, codeVersion: string | null,
  allowed: Allowed, auth: Admission, now = Date.now, mode: FixedRanges["mode"] = "roots") {
  const plan = rangeMutationPlan(config);
  const installed = new FixedRanges(plan, map, now, mode);
  return { stamp: installed.stamp, ...transport(plan, installed, codeVersion, allowed, auth, now, config.app?.admitShard) };
}

function transport(plan: ReturnType<typeof rangeMutationPlan>, publications: RangePublications | FixedRanges,
  version: string | null, allowed: Allowed, auth: Admission, now: () => number, admitShard?: AdmitShard) {
  if (typeof version !== "string" || !version) throw new Error("Missing range code version");
  const codeVersion = version;
  const generation = publications instanceof FixedRanges ? publications.generation : 1;
  const queries = new Map(allowed.queries.map(fn => [fn, rangeRootQuery(plan.config, fn, publications)]));
  const mutations = new Map(allowed.mutations.map(fn => [fn, rangeRootMutation(plan, fn, publications)]));

  const admit = admitShard && shardAdmission(admitShard, auth.verifier.commands);

  function expired(identity: Identity) {
    return identity.exp !== undefined && (!Number.isFinite(identity.exp) || identity.exp * 1000 <= now());
  }

  async function authorize<T>(side: "worker" | "owner", credential: string, kind: Access["kind"], input: WorkerQuery,
    context: Context | HttpContext, run: (identity: Identity, shard: string) => T) {
    const { fn, args, shard: named } = input;
    // Only a new read can select a tenant. A retry must keep its original
    // logical name even if the caller's current organization has changed.
    if (named !== undefined) publications.get(named, input.generation);
    else if (side !== "worker" || kind !== "query") throw new Error("Missing range call shard");
    const access = (kind === "query" ? queries : mutations).get(fn)?.access;
    if (!access || typeof credential !== "string" || !credential || CREDENTIAL_CONTROL.test(credential) || typeof args !== "string")
      throw new Error("Unsupported range call");
    // Never forward caller-supplied sensitivity or renewal options. A lookup
    // failure must escape, distinct from the verifier refusing a credential.
    const opts: EmberAuthVerifyOptions = {};
    if (access.sensitive) opts.sensitive = true;
    let source: { env: EmberEnv; ctx: ExecutionContext; origin: string; ip: string | null } | undefined;
    if ("request" in context) {
      const { request, env, ctx } = context;
      const ip = addressOf(request);
      source = { env, ctx, ip, origin: new URL(request.url).origin };
      if (ip) opts.client = ip;
      opts.waitUntil = p => ctx.waitUntil(p);
    } else {
      if (side === "worker" && admit) throw new Error("Missing range admission context");
      if (context.client) opts.client = context.client;
      if (context.waitUntil) opts.waitUntil = context.waitUntil;
    }
    const identity = structuredClone(await auth.verifier.verify(credential, opts));
    if (!identity || typeof identity.subject !== "string" ||
        (identity.issuer !== undefined && typeof identity.issuer !== "string") || identity.operator || expired(identity))
      throw new Error("Range call denied");
    // Check the registered binding before any map lookup. Only an argument
    // binding needs the decoded wire value here. The owner repeats the check.
    const supplied = access.shard?.fromArg === undefined ? undefined : parse(args);
    let shard = named;
    if (shard === undefined) {
      let routed: string | null | undefined;
      if (access.shard?.fromArg === undefined) routed = claimShardOf(access.shard, identity);
      else {
        if (!isPlainObject(supplied)) throw new EmberError("bad_request", "args must be an object");
        routed = shardFromArg(access.shard, supplied);
        if (routed === null) throw new EmberError("bad_shard", `Invalid shard argument ${access.shard.fromArg}`);
      }
      if (routed === undefined) throw new Error("Missing range query shard");
      publications.get(routed, input.generation);
      shard = routed;
    }
    const fields = access.shard?.fromArg === undefined ? undefined : withDefaults(access.args, supplied);
    const bound = checkShard(fn, access.shard, shard, fields, { identity });
    if (bound?.identity?.operator) throw new Error("Range call denied");
    const admitted = await auth.admit(structuredClone(identity), Object.freeze({ kind, fn, args, shard }));
    if (admitted !== true || expired(identity)) throw new Error("Range call denied");
    // Only the Worker has a client request. Ask once per logical attempt,
    // before a route can refresh or a retained result can be returned.
    if (source && admit) {
      if (!await admit(identity, shard, "http", source))
        throw new EmberError("shard_refused", `The app refused ${shard}`);
      if (expired(identity)) throw new Error("Range call denied");
    }
    return run(identity, shard);
  }

  // A new deployment or publication gets a new cache. Credentials and
  // results live only for the duration of a call.
  function worker(peer: (name: string, target: RangeTarget) => RangePeer) {
    const router = new RangeRouter((name, shard) => {
      const { stamp } = publications.get(shard, generation);
      return peer(name, shard).publishedMap({ codeVersion, publication: stamp });
    }, now);
    const reads = router.measured(), writes = router.measured();
    let queryOwners = 0, mutationOwners = 0;
    return {
      metrics: () => ({
        query: { ...reads.snapshot(), ownerCalls: queryOwners },
        mutation: { ...writes.snapshot(), ownerCalls: mutationOwners },
      }),
      async query(input: WorkerQuery, credential: string, context: Context | HttpContext = {}) {
        const call = { ...input };
        return authorize("worker", credential, "query", call, context, (who, shard) =>
          queries.get(call.fn)!.dispatch(reads, Object.assign(call, { shard }), who, async (name, route, request) => {
            const owner = peer(name, route);
            queryOwners++;
            const reply = await owner.publishedCall({ codeVersion, credential, route, kind: "query", request });
            if (!reply.ok) return reply;
            if (typeof reply.value !== "string") throw new Error("Missing range query result");
            return { ok: true as const, value: reply.value };
          }));
      },
      async mutation(input: Write, credential: string, context: Context | HttpContext = {}) {
        const call = { ...input };
        return authorize("worker", credential, "mutation", call, context, who =>
          mutations.get(call.fn)!.dispatch(writes, call, who, (name, route, request) => {
            const owner = peer(name, route);
            mutationOwners++;
            return owner.publishedCall({ codeVersion, credential, route, kind: "mutation", request });
          }));
      },
    };
  }

  // The receiving object supplies its actual name and boot-checked driver.
  function object(db: DoSqlDriver, name: string | undefined, waitUntil?: Context["waitUntil"]): RangePeer {
    const binding = publications.single();
    const context = waitUntil ? { waitUntil } : {};
    return {
      async publishedMap(version) {
        if (version.codeVersion !== codeVersion || version.publication !== binding.stamp)
          throw new Error("Wrong range directory deployment");
        return binding instanceof FixedRanges ? binding.read(db, name) : readPublishedRange(db, name, binding.pin);
      },
      async publishedCall(delivery) {
        const call = structuredClone(delivery);
        if (call.codeVersion !== codeVersion) throw new Error("Wrong range owner deployment");
        if (call.kind === "query")
          return authorize("owner", call.credential, call.kind, call.request, context, who =>
            queries.get(call.request.fn)!.receive(db, name, call.route, call.request, who));
        if (call.kind !== "mutation") throw new Error("Unsupported range call");
        return authorize("owner", call.credential, call.kind, call.request.op, context, who =>
          mutations.get(call.request.op.fn)!.receive(db, name, call.route, call.request, who));
      },
    };
  }

  // Only the diagnostic pays for the exact snapshot. The code version identifies
  // the build (including hooks). The allowlists can vary within the same build.
  let candidate: string | undefined;
  function inspection(id: string) {
    if (!candidate) {
      const binding = publications.single();
      const snapshot = binding instanceof FixedRanges ? binding.snapshot() : null;
      candidate = sha256Hex(JSON.stringify(["inspection-v1", codeVersion, plan.placement,
        [...queries.keys()].sort(), [...mutations.keys()].sort(), binding.stamp, snapshot]));
    }
    return JSON.stringify([id, candidate]);
  }

  function preflight(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget): void {
    const binding = publications.single();
    const { db, name } = openLocal(state, namespace, target);
    if (binding instanceof FixedRanges) return binding.preflight(db, name, target);
    const { pin } = binding;
    if (typeof target === "string") readPublishedRange(db, name, pin);
    else preflightRangeOwner(db, name, pin, plan, now());
  }

  return {
    worker, object, inspection, preflight,
    *targets(): IterableIterator<RangeTarget> {
      const binding = publications.single();
      if (binding instanceof FixedRanges) yield* binding.targets();
      else {
        const { shard } = binding.pin;
        yield shard;
        yield { shard, generation: 1, owner: 1 };
      }
    },
    boundWorker(env: EmberEnv, namespace: RangeNamespace) {
      return worker((name, target) => rangeStub(env, plan.config.schema.manifest, namespace, target, name));
    },

    // The deployment chooses this object's role, never a caller. Check
    // for a partial write before the first transaction can hide it.
    boot(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget): RangePeer & RangeInspector {
      const directory = typeof target === "string";
      const binding = publications.get(directory ? target : target.shard, directory ? generation : target.generation);
      if (!directory && !(binding instanceof FixedRanges ? binding.hasOwner(target.owner) : target.owner === 1))
        throw new Error("Unknown range owner");
      const { name, db } = openLocal(state, namespace, target);
      const peer = object(db, name, p => state.waitUntil(p));
      return {
        async inspectRange() {
          preflight(state, namespace, target);
          return inspection(state.id.toString());
        },
        publishedMap: directory ? peer.publishedMap : async () => { throw new Error("Expected range directory"); },
        publishedCall: directory ? async () => { throw new Error("Expected range owner"); } : peer.publishedCall,
      };
    },
  };
}
