/**
 * Accepting an invitation makes nobody a member twice (#596). Better Auth's accept (1.7.28,
 * `plugins/organization/routes/crud-invites.mjs`) looks for no member, so somebody invited and then added, by command or
 * by `addMember`, got a second `member` row; `remove-member` then takes one and leaves the other.
 *
 * The check runs as the start of `beforeAcceptInvitation`: after Better Auth's own checks, before the app's hook (which
 * is not asked about an accept that is refused) and before the invitation is marked accepted, so it stays pending.
 *
 * A member row written between this read and Better Auth's insert is refused by the insert (#611, `one-member.ts`), with
 * the same 400: the accept's transaction rolls back, and Better Auth puts the invitation back to pending.
 */
import { getCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { ALREADY_A_MEMBER, isAlreadyAMember } from "./one-member.ts";
import { overlay, viewOf, wrapped } from "./overlay.ts";

type OrganizationOptions = NonNullable<Parameters<typeof organization>[0]>;
type OrgHooks = NonNullable<OrganizationOptions["organizationHooks"]>;

/**
 * Throws when the user is a member of the organization: one read by the two ids, on the organization's Auth shard. At N > 1
 * `addMember` runs it too, after the registration with the user's home, which its own check does not wait for.
 */
export const refuseMember = async ({ user, organization: org }: { user: { id: string }; organization: { id: string } }): Promise<void> => {
  const { adapter } = getCurrentAuthEndpointContext().context;
  const member = await adapter.findOne({ model: "member", where: [{ field: "organizationId", value: org.id }, { field: "userId", value: user.id }], select: ["id"] });
  if (member) throw APIError.from("BAD_REQUEST", ALREADY_A_MEMBER);
};

/**
 * The accept endpoint with a clean refusal (#611): whoever refuses, Better Auth or a hook of the app, its status, body and
 * headers, without the headers the endpoint had collected. Accepting into one team, Better Auth sets the session cookie with that
 * team active before it writes the member; when that write is refused all of it is rolled back, but its answer would
 * still carry the cookie (on the error object, where better-call keeps an endpoint's headers).
 */
export function cleanRefusal<E extends (...a: never[]) => unknown>(accept: E): E {
  const run = async (...a: Parameters<E>): Promise<unknown> => {
    try {
      return await accept(...a);
    } catch (e) {
      if (!isAlreadyAMember(e)) throw e;
      const { status, body, headers, statusCode } = e as APIError;
      throw new APIError(status, body, headers, statusCode);
    }
  };
  return Object.assign(run, accept) as unknown as E;
}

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
  return overlay(p, { endpoints: overlay(given.endpoints, { acceptInvitation: cleanRefusal(acceptInvitation) } as Partial<typeof given.endpoints>) });
}
