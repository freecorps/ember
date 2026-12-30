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
   * from a client with `tokenInUpgrade: true` (any other gives its token once it is connected, so the identity is null here).
   */
  via: "http" | "socket";
  /** The app's variables and bindings, as an action's `ctx.env`. */
  env: Readonly<Partial<ObjectType<Env>>>;
  /** The address that the request comes from (`cf-connecting-ip`), null where it is not known: behind a Worker that does not pass it on. */
  ip: string | null;
  /**
   * What to count callers by: `ip`, but for IPv6 its /64, since one customer has all the addresses of one. `"unknown"` without an
   * `ip`. (Requests that Workers of other zones make all come from one address of Cloudflare's, and share a count.)
   */
  ipKey: string;
  /**
   * Whether Better Auth has an organization of this id: for callers who are not signed in to it, such as a shop's visitors. Asks
   * the Auth object, and keeps a yes: in this isolate, and for a day in Cloudflare's cache of the location. A no is asked again each time.
   * `limit` is asked first, only when the Auth object has to be: anything but `true` answers the caller 429 `shard_rate_limited`, to try again
   * later. Without one, whoever invents ids has the Auth object look each of them up.
   *
   * `organizationExists(key, { limit: async () => (await edgeLimit({ env }, "LOOKUPS", ipKey)).ok })`
   *
   * An organization that was deleted may still be answered yes. Throws when the Auth object does not answer (a 503).
   */
  organizationExists(id: string, options?: { limit?: () => boolean | Promise<boolean> }): Promise<boolean>;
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

/**
 * What to count callers by: the address, but for IPv6 its /64, since one customer has all the addresses of one. `"unknown"` without
 * an address. `ShardAdmission.ipKey`, for the other limits of an app: `addressKey(request.headers.get("cf-connecting-ip"))`.
 */
export function addressKey(ip: string | null): string {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  let host: string;
  try {
    // In one spelling: lower case, no leading zeros, an IPv4 address inside as two groups.
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return "unknown";
  }
  const [head, tail] = host.split("::").map((part) => (part ? part.split(":") : []));
  const all = tail ? [...head!, ...Array<string>(8 - head!.length - tail.length).fill("0"), ...tail] : head!;
  if (all.slice(0, 5).every((g) => g === "0") && all[5] === "ffff") {
    return all.slice(6).flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]).join(".");
  }
  return `${all.slice(0, 4).join(":")}::/64`;
}
