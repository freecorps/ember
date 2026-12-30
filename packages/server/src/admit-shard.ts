// `defineApp({ admitShard })` (#1043, contracts.md "Admitting a shard"): the app judges a shard's name before it is reached. A Durable
// Object is made by its first contact, so a name that somebody invents makes one, with its database, before any function can refuse the
// caller. The runtime's Worker asks here first. Pure TS: no Cloudflare API.

import type { ObjectType, PropertyValidators } from "@freecorps/ember-values";
import { ownIdentity } from "./functions.ts";
import type { Identity } from "./types.ts";

/** What a client asks for. */
export interface ShardAdmission<Env extends PropertyValidators = PropertyValidators> {
  /** The whole name (`"org:acme"`), well formed and of a kind that the schema declares. */
  shard: string;
  /** `"org"` */
  kind: string;
  /** `"acme"` */
  key: string;
  /**
   * How it is reached. `"http"`: a query, mutation or action called over HTTP. `"socket"`: a WebSocket that opens; its identity is known only
   * from a client with `tokenInUpgrade: true` (any other gives its token once it is connected, so the identity is null here). `"upload"`: the
   * requests of an upload, which carry the ticket that a mutation gave and not who asks, so the identity is always null.
   */
  via: "http" | "socket" | "upload";
  /** The app's variables and bindings, as an action's `ctx.env`. */
  env: Readonly<Partial<ObjectType<Env>>>;
}

/**
 * Whether a client may reach a shard at all. `identity`: the verified one, null for an anonymous caller. Only `true` admits; a throw is an
 * answer of 503, and is told to `onError`.
 */
export type AdmitShard<Env extends PropertyValidators = PropertyValidators> = (identity: Identity | null, request: ShardAdmission<Env>) => boolean | Promise<boolean>;

/** @internal Asks the app. Rejects with what it threw. */
export async function admitsShard(admit: AdmitShard, identity: Identity | null, r: Omit<ShardAdmission, "kind" | "key">): Promise<boolean> {
  const at = r.shard.indexOf(":");
  return (await admit(identity && ownIdentity(identity), { ...r, kind: r.shard.slice(0, at), key: r.shard.slice(at + 1) })) === true;
}
