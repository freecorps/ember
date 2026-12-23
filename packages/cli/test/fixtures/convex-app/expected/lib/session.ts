// #238 items 5 and 7: helpers shared by queries, mutations and actions, and WebCrypto hashing.
import { syncValue, sha256, hmacSha256 } from "@freecorps/ember-server";
import { errors } from "../errors";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";

type AnyCtx = QueryCtx | MutationCtx | ActionCtx;

/** The caller's token identifier, or null: a ctx of any kind (an alias of a union with ActionCtx). */
export async function callerToken(ctx: AnyCtx): Promise<string | null> {
  const identity = await ctx.auth.getUserIdentity();
  return identity ? identity.subject : null;
}

/** `callerToken` for queries and mutations (synchronous): added by `ember migrate convex`, actions keep the original. Keep the two in step. */
export function callerTokenSync(ctx: Exclude<AnyCtx, { runAction: unknown }>): string | null {
  const identity = syncValue(ctx.auth.getUserIdentity());
  return syncValue(identity ? identity.subject : null);
}

/** The caller's token identifier, or UNAUTHENTICATED: an inline union, calling another mixed helper. */
export const requireCaller = async (ctx: QueryCtx | ActionCtx) => {
  const token = await callerToken(ctx);
  if (!token) throw errors.Unauthenticated("UNAUTHENTICATED");
  return token;
};

/** `requireCaller` for queries and mutations (synchronous): added by `ember migrate convex`, actions keep the original. Keep the two in step. */
export const requireCallerSync = (ctx: QueryCtx) => {
  const token = callerTokenSync(ctx);
  if (!token) throw errors.Unauthenticated("UNAUTHENTICATED");
  return token;
};

/** Hex SHA-256 of a string (WebCrypto). */
export function tokenHash(token: string): string {
  const bytes = new TextEncoder().encode(token);
  const digest = sha256(bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Base64 HMAC-SHA-256 of a body (WebCrypto). */
export function signBody(secret: string, body: string): string {
  const enc = new TextEncoder();
  const key = enc.encode(secret);
  if (!key.length) throw new DOMException("Zero-length key is not supported", "DataError");
  const mac = hmacSha256(key, enc.encode(body));
  return syncValue(btoa(String.fromCharCode(...new Uint8Array(mac))));
}
