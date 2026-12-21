// #238 items 5 and 7: helpers shared by queries, mutations and actions, and WebCrypto hashing.
import { ConvexError } from "convex/values";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";

type AnyCtx = QueryCtx | MutationCtx | ActionCtx;

/** The caller's token identifier, or null: a ctx of any kind (an alias of a union with ActionCtx). */
export async function callerToken(ctx: AnyCtx): Promise<string | null> {
  const identity = await ctx.auth.getUserIdentity();
  return identity ? identity.subject : null;
}

/** The caller's token identifier, or UNAUTHENTICATED: an inline union, calling another mixed helper. */
export const requireCaller = async (ctx: QueryCtx | ActionCtx) => {
  const token = await callerToken(ctx);
  if (!token) throw new ConvexError("UNAUTHENTICATED");
  return token;
};

/** Hex SHA-256 of a string (WebCrypto). */
export async function tokenHash(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Base64 HMAC-SHA-256 of a body (WebCrypto). */
export async function signBody(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: { name: "SHA-256" } }, false, ["sign", "verify"]);
  const mac = await crypto.subtle.sign({ name: "HMAC" }, key, enc.encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}
