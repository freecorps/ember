// #225. Private constructor adapter for a fixed deployment. No lookup, RPC
// argument or stored record can add a tenant or choose a replacement copy.
import { DurableObject } from "cloudflare:workers";
import { rangeAddress, type RangeNamespace, type RangeTarget } from "./stubs.ts";
import type { rangeRpc, RangeDelivery, RangeInspector, RangePeer } from "./range-rpc.ts";

type Namespace = Pick<RangeNamespace, "idFromName">;
type Deployment = Pick<ReturnType<typeof rangeRpc>, "targets" | "boot" | "inspection">;
type Role = Pick<Deployment, "boot" | "inspection"> & { target: RangeTarget };

function rolesOf(installations: readonly Deployment[], namespace: Namespace) {
  const roles = new Map<string, Role>();
  for (const deployment of installations) {
    for (const target of deployment.targets()) {
      const key = rangeAddress(namespace, target).id.toString();
      if (roles.has(key)) throw new Error("Conflicting range object roles");
      roles.set(key, { target, boot: deployment.boot, inspection: deployment.inspection });
    }
  }
  if (!roles.size) throw new Error("Empty range deployment");
  return roles;
}

/** Private diagnostic for a trusted inventory. Validate it all before the first
 * RPC. A failure invalidates the whole pass. Success is never an admission grant. */
export async function inspectRangeDeployment(installations: readonly Deployment[],
  namespace: Namespace & { get(id: DurableObjectId): RangeInspector }) {
  const roles = rolesOf(installations, namespace);
  for (const [key, { target, inspection }] of roles) {
    const { id } = rangeAddress(namespace, target);
    const reply = await namespace.get(id).inspectRange();
    if (reply !== inspection(key)) throw new Error("Wrong range inspection reply");
  }
  return roles.size;
}

/** One factory per deployment. Only the installed roles survive across
 * constructors. Drivers, object instances and credentials never enter the index. */
export function rangeBoot(install: () => readonly Deployment[]) {
  const indexes = new WeakMap<Namespace, Map<string, Role>>();
  return (state: DurableObjectState, namespace: Namespace): RangePeer & RangeInspector => {
    let roles = indexes.get(namespace);
    if (!roles) {
      roles = rolesOf(install(), namespace);
      indexes.set(namespace, roles);
    }
    const role = roles.get(state.id.toString());
    if (!role) throw new Error("Unconfigured range object");
    // Recheck the actual id and boot guard on every construction, including
    // a warm index hit. No durable record is initialized by this path.
    return role.boot(state, namespace, role.target);
  };
}

/** The deployment's subclass supplies the trusted peer in its constructor. */
export abstract class RangeObject<Env> extends DurableObject<Env> implements RangePeer {
  readonly #peer: RangePeer & RangeInspector;
  protected constructor(state: DurableObjectState, env: Env, boot: ReturnType<typeof rangeBoot>, namespace: Namespace) {
    super(state, env);
    this.#peer = boot(state, namespace);
  }

  inspectRange() {
    return this.#peer.inspectRange();
  }

  publishedMap(version: Parameters<RangePeer["publishedMap"]>[0]) {
    return this.#peer.publishedMap(version);
  }

  publishedCall(delivery: RangeDelivery) {
    return this.#peer.publishedCall(delivery);
  }
}
