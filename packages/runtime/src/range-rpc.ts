// Private, signed-in first-owner or fixed interval transport. Each peer gets its own installed
// publication set and admission hook. Never accept either from an RPC argument.
import { checkShard, claimShardOf, EmberError, sha256Hex, type AdmitShard, type AppOrigins, type FunctionErrorHandler, type CreationJournal, type CatalogScope, type Identity, type RangeMap, type RangeRoute } from "@freecorps/ember-server";
import { isPlainObject, withDefaults } from "@freecorps/ember-values";
import { rangeHttp, type HttpContext } from "./range-http.ts";
import { PlatformFailure, rpc, type PlatformCall } from "./http-call.ts";
import { addressOf, AdmissionLimited, shardAdmission } from "./organizations.ts";
import { shardFromArg } from "./shard-name.ts";
import { FixedInstallations, FixedRanges } from "./range-fixed.ts";
import { parse } from "./wire.ts";
import { CREDENTIAL_CONTROL, type EmberEnv, type EmberAuthHook, type EmberAuthVerifyOptions } from "./config.ts";
import type { RangeInvocation } from "./range-dispatch.ts";
import { inspectRangeCatalog, type InventoryRoot, type ReadInventory } from "./range-inventory.ts";
import { readPublishedRange } from "./range-journal.ts";
import { rangeRootMutation, type PublishedMutation } from "./range-mutation.ts";
import { rangeMutationPlan } from "./range-placement.ts";
import { preflightRangeOwner, RangePublications } from "./range-owner.ts";
import { rangeReply, RangeOperationError, type OperationFailure, RangeAppError, rangeRootQuery, type RangeQueryRequest } from "./range-query.ts";
import { RangeRouter, type RangeAnswer } from "./ranges.ts";
import { checkedRangeName, rangeStub, type RangeNamespace, type RangeTarget } from "./stubs.ts";
import { guardAtBoot } from "./turn-guard.ts";
import { DoSqlDriver } from "./sql-driver.ts";

type Read = Omit<RangeQueryRequest, "identity" | "publication">;
type WorkerQuery = Omit<Read, "shard"> & { shard?: string };
type Write = Omit<RangeInvocation, "identity">;
// Only the private fetch adapter can mark a call as fresh. A direct RPC
// must supply its original generation, even with an HTTP admission context.
const fresh = Symbol("fresh HTTP call");
type Attempt<T> = Omit<T, "generation"> & { generation: number | typeof fresh };
type Access = Readonly<{ kind: "query" | "mutation"; fn: string; args: string; shard: string }>;
type Context = Pick<EmberAuthVerifyOptions, "client" | "waitUntil">;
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
type Denial = "unauthenticated" | "shard_refused";
class RangeDenied extends EmberError<Denial> {
  constructor(code: Denial) { super(code, "Range call denied"); }
}

export interface RangePeer {
  publishedMap(expected: Version): Promise<RangeMap>;
  publishedCall(delivery: RangeDelivery): Promise<RangeAnswer<string | null> | OperationFailure | { ok: false; code: Denial }>;
}

// Refusals stop the attempt before the router can treat one as a stale map.
async function deliver(peer: RangePeer, delivery: RangeDelivery, report?: PlatformCall): Promise<RangeAnswer<string | null>> {
  // A transport exception can follow a commit. Never turn it into an
  // authentication refusal that an HTTP client could resend automatically.
  const reply = report ? await rpc(report, () => peer.publishedCall(delivery)) : await peer.publishedCall(delivery);
  if (reply.ok) return reply;
  if (reply.code === "WrongRange") return { ok: false, code: reply.code };
  if (reply.code === "RangeRefused") throw new RangeOperationError(reply.refusal);
  if (reply.code === "QueryError" || reply.code === "MutationError") {
    if ((reply.code === "QueryError") !== (delivery.kind === "query")) throw new Error("Unexpected range application error");
    throw new RangeAppError(reply.error);
  }
  throw new RangeDenied(reply.code);
}

type App = Parameters<typeof rangeMutationPlan>[0] & { app?: { origins?: AppOrigins; admitShard?: AdmitShard; onError?: FunctionErrorHandler | undefined } };
type Allowed = { queries: readonly string[]; mutations: readonly string[] };

export function rangeRpc(config: App, publication: CreationJournal | readonly CreationJournal[],
  codeVersion: string | null, allowed: Allowed, auth: Admission, now = Date.now) {
  const publications = new RangePublications(config.schema.manifest.version, publication);
  const plan = rangeMutationPlan(config);
  return {
    ...transport(plan, publications, codeVersion, allowed, auth, now, config.app),
    inspectCatalog: (pins: readonly CatalogScope[], read: ReadInventory, root: InventoryRoot) =>
      inspectRangeCatalog(publications, pins, read, root),
  };
}

function openLocal(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget) {
  const name = checkedRangeName(namespace, state.id, target);
  const guard = guardAtBoot(state.storage.sql, state.id.toString());
  if (guard.stop) throw guard.stop;
  const db = new DoSqlDriver(state.storage);
  db.guard.known(guard.exists);
  return { name, db };
}

export function fixedRangeRpc(config: App, map: RangeMap | readonly RangeMap[], codeVersion: string | null,
  allowed: Allowed, auth: Admission, now = Date.now, mode: FixedRanges["mode"] = "roots") {
  const plan = rangeMutationPlan(config);
  const installed = new FixedInstallations(plan, map, now, mode);
  return { get stamp() { return installed.single().stamp; }, ...transport(plan, installed, codeVersion, allowed, auth, now, config.app) };
}

function transport(plan: ReturnType<typeof rangeMutationPlan>, publications: RangePublications | FixedInstallations,
  version: string | null, allowed: Allowed, auth: Admission, now: () => number, app: App["app"]) {
  if (typeof version !== "string" || !version) throw new Error("Missing range code version");
  const codeVersion = version;
  const generationOf = (shard: string) => publications instanceof FixedInstallations ? publications.current(shard).generation : 1;
  const queries = new Map(allowed.queries.map(fn => [fn, rangeRootQuery(plan.config, fn, publications)]));
  const mutations = new Map(allowed.mutations.map(fn => [fn, rangeRootMutation(plan, fn, publications)]));

  const admit = app?.admitShard && shardAdmission(app.admitShard, auth.verifier.commands);

  function expired(identity: Identity) {
    return identity.exp !== undefined && (!Number.isFinite(identity.exp) || identity.exp * 1000 <= now());
  }

  type Binding = ReturnType<typeof publications.single>;
  async function authorize<T>(side: "worker" | Binding, credential: string, kind: Access["kind"], input: Attempt<WorkerQuery>,
    context: Context | HttpContext, run: (identity: Identity, shard: string, generation: number) => T, report?: PlatformCall) {
    const { fn, args, shard: named } = input;
    // Only a new read can select a tenant. A retry must keep its original
    // logical name even if the caller's current organization has changed.
    const http = side === "worker" && "request" in context;
    const generation = input.generation;
    if (generation === fresh && !http) throw new Error("Unexpected fresh range call");
    if (named === undefined) {
      if (side !== "worker" || kind !== "query") throw new Error("Missing range call shard");
    } else if (!http && generation !== fresh) {
      // The registry is shared, but a receiving object serves exactly one tenant.
      const binding = publications.get(named, generation);
      if (side !== "worker" && binding !== side) throw new Error("Wrong range receiver");
    }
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
    let identity;
    try {
      identity = structuredClone(await auth.verifier.verify(credential, opts));
    } catch (e) {
      if (report) throw new PlatformFailure("auth_unavailable", report, e);
      throw e;
    }
    if (!identity || typeof identity.subject !== "string" ||
        (identity.issuer !== undefined && typeof identity.issuer !== "string") || identity.operator || expired(identity))
      throw new RangeDenied("unauthenticated");
    // Check the registered binding before any map lookup. Only an argument
    // binding needs the decoded wire value here. The owner repeats the check.
    const supplied = access.shard?.fromArg === undefined ? undefined : parse(args);
    let shard = named;
    if (access.shard?.fromArg !== undefined) {
      // Even a named call must not coerce an object in checkShard.
      if (!isPlainObject(supplied)) throw new EmberError("bad_request", "args must be an object");
      const routed = shardFromArg(access.shard, supplied);
      if (routed === null) throw new EmberError("bad_shard", `Invalid shard argument ${access.shard.fromArg}`);
      shard ??= routed;
    } else if (shard === undefined) {
      shard = claimShardOf(access.shard, identity);
    }
    if (shard === undefined) throw new EmberError("bad_shard", "Missing range query shard");
    if (report) report.shard = shard;
    const fields = access.shard?.fromArg === undefined ? undefined : withDefaults(access.args, supplied);
    const bound = checkShard(fn, access.shard, shard, fields, { identity });
    if (bound?.identity?.operator) throw new RangeDenied("shard_refused");
    // An HTTP caller must prove the binding before learning whether a tenant is installed.
    const pinned = generation === fresh ? generationOf(shard) : generation;
    if (http || named === undefined) publications.get(shard, pinned);
    // A hook may throw an EmberError with the same code as a client mistake.
    // Only our own refusals should become client errors over HTTP.
    let admitted;
    try {
      admitted = await auth.admit(structuredClone(identity), Object.freeze({ kind, fn, args, shard }));
    } catch (e) {
      if (report) throw new PlatformFailure("unavailable", report, e);
      throw e;
    }
    if (admitted !== true || expired(identity))
      throw new RangeDenied(admitted !== true ? "shard_refused" : "unauthenticated");
    // Only the Worker has a client request. Ask once per logical attempt,
    // before a route can refresh or a retained result can be returned.
    if (source && admit) {
      let accepted;
      try {
        accepted = await admit(identity, shard, "http", source);
      } catch (e) {
        if (report && !(e instanceof AdmissionLimited)) throw new PlatformFailure("unavailable", report, e);
        throw e;
      }
      if (!accepted)
        throw new EmberError("shard_refused", `The app refused ${shard}`);
      if (expired(identity)) throw new EmberError("unauthenticated", "Range call denied");
    }
    return run(identity, shard, pinned);
  }

  // A new deployment or publication gets a new cache. Credentials and
  // results live only for the duration of a call.
  function worker(peer: (name: string, target: RangeTarget) => RangePeer) {
    const router = new RangeRouter((name, shard) => {
      const { stamp } = publications.get(shard, generationOf(shard));
      return peer(name, shard).publishedMap({ codeVersion, publication: stamp });
    }, now);
    const reads = router.measured(), writes = router.measured();
    let queryOwners = 0, mutationOwners = 0;
    async function query(input: Attempt<WorkerQuery>, credential: string, context: Context | HttpContext = {}, report?: PlatformCall) {
      const call = { ...input };
      return authorize("worker", credential, "query", call, context, (who, shard, generation) =>
        queries.get(call.fn)!.dispatch(reads, Object.assign(call, { shard, generation }), who, async (name, route, request) => {
          const owner = peer(name, route);
          queryOwners++;
          const reply = await deliver(owner, { codeVersion, credential, route, kind: "query", request });
          if (!reply.ok) return reply;
          if (typeof reply.value !== "string") throw new Error("Missing range query result");
          return { ok: true as const, value: reply.value };
        }), report);
    }

    async function mutation(input: Attempt<Write>, credential: string, context: Context | HttpContext = {}, report?: PlatformCall) {
      const call = { ...input };
      return authorize("worker", credential, "mutation", call, context, (who, _shard, generation) =>
        mutations.get(call.fn)!.dispatch(writes, Object.assign(call, { generation }), who, (name, route, request) => {
          const owner = peer(name, route);
          mutationOwners++;
          return deliver(owner, { codeVersion, credential, route, kind: "mutation", request }, report);
        }), report);
    }

    return {
      metrics: () => ({
        query: { ...reads.snapshot(), ownerCalls: queryOwners },
        mutation: { ...writes.snapshot(), ownerCalls: mutationOwners },
      }),
      query: (input: WorkerQuery, token: string, context?: Context | HttpContext) => query(input, token, context),
      mutation: (input: Write, token: string, context?: Context | HttpContext) => mutation(input, token, context),
      fetch: rangeHttp({
        query: {
          registry: queries,
          dispatch: (input, token, context, report) => query({ ...input, generation: fresh }, token, context, report),
        },
        mutation: {
          registry: mutations,
          dispatch(input, token, context, report) {
            if (input.shard === undefined) throw new EmberError("bad_shard", "Missing range mutation shard");
            // Socket client ids are nonempty. Allocate once per POST, outside
            // the router so a pre-execution refresh keeps the same invocation.
            return mutation({ ...input, generation: fresh, shard: input.shard, clientId: "", mid: JSON.stringify(crypto.randomUUID()),
              seed: crypto.getRandomValues(new Uint32Array(1))[0]! }, token, context, report);
          },
        },
      }, now, app?.origins, app?.onError),
    };
  }

  // Capture a single binding for every physical role. Share the compiled
  // dispatchers across tenants, but never share their inspection digests.
  function installation(select: () => Binding) {
    // The receiving object supplies its actual name and boot-checked driver.
    function object(db: DoSqlDriver, name: string | undefined, waitUntil?: Context["waitUntil"]): RangePeer {
      const binding = select();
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
          try {
            if (call.kind === "query")
              return await authorize(binding, call.credential, call.kind, call.request, context, who =>
                rangeReply(() => queries.get(call.request.fn)!.receive(db, name, call.route, call.request, who), "QueryError", call.request.fn));
            if (call.kind !== "mutation") throw new Error("Unsupported range call");
            return await authorize(binding, call.credential, call.kind, call.request.op, context, who =>
              rangeReply(() => mutations.get(call.request.op.fn)!.receive(db, name, call.route, call.request, who), "MutationError", call.request.op.fn));
          } catch (e) {
            // workerd discards exception subclasses over RPC. Only transport
            // refusals have this type, never a hook or handler's EmberError.
            if (e instanceof RangeDenied) return { ok: false, code: e.code };
            throw e;
          }
        },
      };
    }

    // Only the diagnostic pays for the exact snapshot. The code version identifies
    // the build (including hooks). The allowlists can vary within the same build.
    let candidate: string | undefined;
    function inspection(id: string) {
      if (!candidate) {
        const binding = select();
        const snapshot = binding instanceof FixedRanges ? binding.snapshot() : null;
        candidate = sha256Hex(JSON.stringify(["inspection-v1", codeVersion, plan.placement,
          [...queries.keys()].sort(), [...mutations.keys()].sort(), binding.stamp, snapshot]));
      }
      return JSON.stringify([id, candidate]);
    }

    function preflight(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget): void {
      const binding = select();
      const { db, name } = openLocal(state, namespace, target);
      if (binding instanceof FixedRanges) return binding.preflight(db, name, target);
      const { pin } = binding;
      if (typeof target === "string") readPublishedRange(db, name, pin);
      else preflightRangeOwner(db, name, pin, plan, now());
    }

    return {
      object, inspection, preflight,
      *targets(): IterableIterator<RangeTarget> {
        const binding = select();
        if (binding instanceof FixedRanges) yield* binding.targets();
        else {
          const { shard } = binding.pin;
          yield shard;
          yield { shard, generation: 1, owner: 1 };
        }
      },
      // The deployment chooses this object's role, never a caller. Check
      // for a partial write before the first transaction can hide it.
      boot(state: DurableObjectState, namespace: Pick<RangeNamespace, "idFromName">, target: RangeTarget): RangePeer & RangeInspector {
        const directory = typeof target === "string";
        const binding = publications.get(directory ? target : target.shard, directory ? generationOf(target) : target.generation);
        if (binding !== select()) throw new Error("Wrong range receiver");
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

  return {
    worker,
    ...installation(() => publications.single()),
    installations() {
      return [...publications.bindings()].map(binding => installation(() => binding));
    },
    boundWorker(env: EmberEnv, namespace: RangeNamespace) {
      return worker((name, target) => rangeStub(env, plan.config.schema.manifest, namespace, target, name));
    },
  };
}
