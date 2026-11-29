/**
 * The bridge between `e2eeComponent` and Better Auth's `organization` plugin (docs/design/e2ee.md §5.3.3), server
 * side, over the org shard's replica tables (`ember.replicate.organization` in `auth.config.ts`: `auth:organization`,
 * `auth:member` in `org:<organizationId>`).
 *
 * Two independent checks guard every administrative org event:
 * - the SERVER requires the caller's Better Auth role (`owner` / `admin`, `owner` for `org_init` and
 *   `recovery_reset`), read in the same transaction from the shard's `auth:member` (defense in depth);
 * - every CLIENT requires the cryptographic signature of an admin valid in the org sigchain (`verifyOrgSigchain`).
 * A compromised server can skip the first; it cannot forge the second.
 *
 * ## Revocation flow (Better Auth → sigchain)
 * 1. An owner removes a member in Better Auth. The `auth:member` row disappears from the org shard by replication,
 *    and `e2eeAuthTriggers` records a pending revocation (`pending_revocations`) in the same transaction.
 * 2. From that moment the server serves the removed user no keybox and no grant of the org (and the helper finds no
 *    role for them). This is the server's part, immediate but not cryptographic.
 * 3. An admin's client lists `revocations.pending`, signs `remove_member`, then `rotate_org_epoch` /
 *    `rotate_scope_epoch` for the scopes the user had, and publishes keyboxes of the new epochs for the ACTIVE
 *    members only (`sealForMembers`): forward revocation. New data uses the new epoch; what the user saved before
 *    stays theirs (retroactive revocation of single items is a `rekey`, PR 7). The `remove_member` link resolves the
 *    pending row.
 * A member who lost the admin role (`demoted`) is listed too, for a `remove_admin`.
 *
 * ## Sign-out
 * Key zeroization on the client is `E2eeKeyring.clear()` (`@freecorps/ember-e2ee/keys`), wired to the client's
 * identity changes (`signOut`, account switch, an `authExpired` that ends signed out) by `clearKeysOnIdentityChange`,
 * re-exported here. The `multiTab` broadcast to other tabs is PR 5 (`keyring.onClear`).
 */
import type { E2eeComponentApi } from "./component.ts";

export { clearKeysOnIdentityChange, E2eeKeyring } from "./keys.ts";

/** Better Auth roles that may append administrative org links and publish keyboxes, by default. */
export const DEFAULT_ADMIN_ROLES: readonly string[] = Object.freeze(["owner", "admin"]);

/** Better Auth stores several roles comma-separated (`"admin,member"`). */
export const rolesOf = (role: string | null | undefined): string[] => (role ?? "").split(",").map((r) => r.trim()).filter(Boolean);

type Replica = Record<string, unknown>;
interface ReplicaQuery {
  withIndex(name: string, f?: (q: { eq(field: string, value: unknown): unknown }) => unknown): ReplicaQuery;
  first(): Replica | null;
}
type ReadCtx = { db: unknown };
const replicaDb = (ctx: ReadCtx) => ctx.db as { query(table: string): ReplicaQuery };

/** The Better Auth organization this shard belongs to (its `auth:organization` replica row), or null. */
export function betterAuthOrgId(ctx: ReadCtx): string | null {
  const org = replicaDb(ctx).query("auth:organization").first();
  return typeof org?.id === "string" ? org.id : null;
}

/** `userId`'s role in this shard's organization (`auth:member`), or null when not a member. */
export function betterAuthRole(ctx: ReadCtx, userId: string): string | null {
  const m = replicaDb(ctx)
    .query("auth:member")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  return typeof m?.role === "string" ? m.role : null;
}

/** Whether a Better Auth role string (possibly comma-separated) includes one of `roles`. */
export const hasRole = (role: string | null | undefined, roles: readonly string[] = DEFAULT_ADMIN_ROLES): boolean => rolesOf(role).some((r) => roles.includes(r));

type MemberDoc = { userId?: unknown; organizationId?: unknown; role?: unknown } | null;
type Change = { operation: "insert" | "update" | "delete"; oldDoc: unknown; newDoc: unknown };
type TriggerCtx = { runMutation(fn: unknown, args?: unknown): unknown };

/**
 * Triggers for `defineTriggers` on the `auth:member` replica (`ember/triggers.ts`):
 *
 *   export default defineTriggers({ ...e2eeAuthTriggers(components.e2ee) });
 *
 * A member removed in Better Auth becomes a pending revocation (see the module comment); an admin who lost the
 * role, a pending `remove_admin`; a member added back clears their pending removal.
 */
export function e2eeAuthTriggers(component: Pick<E2eeComponentApi, "revocations">, options: { adminRoles?: readonly string[] } = {}): { "auth:member": (ctx: TriggerCtx, change: Change) => void } {
  const admins = options.adminRoles ?? DEFAULT_ADMIN_ROLES;
  return {
    "auth:member": (ctx, change) => {
      const before = change.oldDoc as MemberDoc;
      const after = change.newDoc as MemberDoc;
      const doc = after ?? before;
      if (typeof doc?.userId !== "string" || typeof doc.organizationId !== "string") return;
      const base = { orgId: doc.organizationId, userId: doc.userId };
      if (change.operation === "delete") ctx.runMutation(component.revocations.memberChanged, { ...base, change: "removed" });
      else if (change.operation === "insert") ctx.runMutation(component.revocations.memberChanged, { ...base, change: "added" });
      else if (hasRole(before?.role as string, admins) && !hasRole(after?.role as string, admins)) ctx.runMutation(component.revocations.memberChanged, { ...base, change: "demoted" });
    },
  };
}
