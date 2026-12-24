/**
 * Accepting an invitation makes nobody a member twice (#596). Better Auth's accept (1.7.28,
 * `plugins/organization/routes/crud-invites.mjs`) looks for no member, so somebody invited and then added, by command or
 * by `addMember`, got a second `member` row; `remove-member` then takes one and leaves the other.
 *
 * The check runs as the start of `beforeAcceptInvitation`: after Better Auth's own checks, before the app's hook (which
 * is not asked about an accept that is refused) and before the invitation is marked accepted, so it stays pending.
 *
 * Not closed (#611): a member row written between this read and Better Auth's insert, which are not one transaction (an
 * `addMember` during an accept; two `addMember` calls when the app's own hook waits for something).
 */
import { getCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { overlay, viewOf, wrapped } from "./overlay.ts";

type OrganizationOptions = NonNullable<Parameters<typeof organization>[0]>;
type OrgHooks = NonNullable<OrganizationOptions["organizationHooks"]>;

/** Better Auth's refusal of an invitation to a member, from its own invite endpoint (`ORGANIZATION_ERROR_CODES`). */
const ALREADY = { code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", message: "User is already a member of this organization" };

/**
 * Throws when the user is a member of the organization: one read by the two ids, on the organization's Auth shard. At N > 1
 * `addMember` runs it too, after the registration with the user's home, which its own check does not wait for.
 */
export const refuseMember = async ({ user, organization: org }: { user: { id: string }; organization: { id: string } }): Promise<void> => {
  const { adapter } = getCurrentAuthEndpointContext().context;
  const member = await adapter.findOne({ model: "member", where: [{ field: "organizationId", value: org.id }, { field: "userId", value: user.id }], select: ["id"] });
  if (member) throw APIError.from("BAD_REQUEST", ALREADY);
};

/**
 * One Auth DO: the app's organization plugin with that check in its accept endpoint alone. Every other endpoint and the
 * options stay the app's own objects; the endpoint reads them per request, a hook another plugin's `init` writes
 * included. (N > 1 rebuilds the whole plugin, `rebuildOrganization`.)
 */
export function acceptOnce(p: BetterAuthPlugin): BetterAuthPlugin {
  const given = p as BetterAuthPlugin & { options?: OrganizationOptions };
  if (!given.endpoints || !("acceptInvitation" in given.endpoints)) return p;
  const hooks = viewOf<OrgHooks>(
    () => given.options?.organizationHooks,
    (app) =>
      overlay(app, wrapped<OrgHooks, "beforeAcceptInvitation">({}, "beforeAcceptInvitation", () => app.beforeAcceptInvitation, (hook) => async (d) => {
        await refuseMember(d);
        await hook?.call(app, d);
      })),
  );
  const { acceptInvitation } = organization(overlay(given.options ?? {}, { get organizationHooks() { return hooks(); } })).endpoints;
  return overlay(p, { endpoints: overlay(given.endpoints, { acceptInvitation } as Partial<typeof given.endpoints>) });
}
