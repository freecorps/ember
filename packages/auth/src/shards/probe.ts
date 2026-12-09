/**
 * The probe's answer on one Auth shard (docs/design/auth-sharding.md §3.1 step 5, #217 c4a): whether this shard holds a
 * live verification row for a token-only link. The identifier is computed as the endpoint computes it: the plugin's
 * `storeToken` (one-time-token, magic-link: plain, `"hashed"` or a custom hasher), then Better Auth's
 * `verification.storeIdentifier`, which `findVerificationValue` applies itself. A probe reads, never consumes.
 */
import type { AuthProbeKind } from "../routing.ts";

interface ProbeContext {
  internalAdapter: { findVerificationValue(identifier: string): Promise<{ expiresAt?: Date | string | number } | null> };
}
type Plugin = { id: string; options?: unknown };

/** Better Auth's `defaultKeyHasher` (one-time-token, magic-link `storeToken: "hashed"`): SHA-256, base64url, unpadded. */
async function sha256url(token: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return btoa(String.fromCharCode(...d)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The token as `plugin` stores it (its `storeToken` option; plain by default). */
async function stored(plugins: readonly Plugin[], plugin: string, token: string): Promise<string> {
  const o = (plugins.find((p) => p.id === plugin)?.options as { storeToken?: unknown } | undefined)?.storeToken;
  if (o === "hashed") return sha256url(token);
  if (typeof o === "object" && o !== null && (o as { type?: unknown }).type === "custom-hasher") return (o as { hash: (t: string) => Promise<string> }).hash(token);
  return token;
}

/** The verification identifier Better Auth 1.7.28 writes for a link of `kind` (before `storeIdentifier`). */
export async function probeIdentifier(plugins: readonly Plugin[], kind: AuthProbeKind, token: string): Promise<string> {
  switch (kind) {
    case "reset":
      return `reset-password:${token}`;
    case "deleteUser":
      return `delete-account-${token}`;
    case "state":
    case "expo":
      return `auth-state:${token}`;
    case "oneTimeToken":
      return `one-time-token:${await stored(plugins, "one-time-token", token)}`;
    case "magicLink":
      return `magic-link:${await stored(plugins, "magic-link", token)}`;
    case "siwe":
      return `siwe:${token}`;
  }
}

export async function ownsVerification(ctx: ProbeContext, plugins: readonly Plugin[], kind: AuthProbeKind, token: string): Promise<boolean> {
  const row = await ctx.internalAdapter.findVerificationValue(await probeIdentifier(plugins, kind, token));
  return !!row && (row.expiresAt === undefined || new Date(row.expiresAt).getTime() > Date.now());
}
