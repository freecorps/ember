/**
 * #497 (`init-writes.test.ts`): a plugin whose `init` changes the app's options in place, as Better Auth lets it: through
 * the context (`ctx.options`, `ctx.getPlugin`) and through the objects the app also gave to Better Auth. Each write
 * either denies something or allows it, so one that is lost shows. At one Auth DO and at N = 4.
 */
import { APIError } from "better-auth/api";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { organization } from "better-auth/plugins";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuth } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";
import { ORG_STRIPE_PLACE_KEY } from "./org-stripe.ts";

export const INIT_WRITES_SHARDS = 4;
/** Users whose next session is denied. */
export const noSession = new Set<string>();

/** Whether sign-up hides that an email exists. */
export const hidden = { on: false };

type OrganizationOptions = NonNullable<Parameters<typeof organization>[0]>;
const deny = (what: unknown) => {
  if (String(what).startsWith("blocked")) throw new APIError("FORBIDDEN", { message: "test: denied" });
};

function build(binding: string, shards?: number) {
  // The app keeps both objects; the plugin below writes to them after Ember has built the Auth DO's options.
  const given: OrganizationOptions = { organizationHooks: {}, sendInvitationEmail: async () => undefined };
  const user: NonNullable<BetterAuthOptions["user"]> = { deleteUser: { enabled: true }, changeEmail: { enabled: true } };
  const writer: BetterAuthPlugin = {
    id: "test-init-writes",
    init: (ctx) => {
      const org = (ctx.getPlugin as (id: string) => { options: OrganizationOptions } | null)("organization")!;
      org.options.organizationHooks!.beforeCreateInvitation = async (d) => deny(d.invitation.email);
      ctx.options.user!.deleteUser!.beforeDelete = async (u) => deny(u.email);
      ctx.options.user!.changeEmail!.updateEmailWithoutVerification = true;
      ctx.options.databaseHooks!.session!.create!.before = async (s) => (noSession.has(s.userId) ? false : undefined);
      Object.defineProperty(ctx.options.emailAndPassword!, "autoSignIn", { get: () => !hidden.on });
      // On the app's own objects: a hook Ember also runs one of, and one it does not.
      given.organizationHooks!.beforeCreateOrganization = async (d) => deny(d.organization.name);
      given.organizationHooks!.beforeUpdateOrganization = async (d) => deny(d.organization.name);
      user.deleteUser!.afterDelete = async (u) => void deleted.push(u.email);
    },
  };
  const settings = { project: "plug-init-writes", binding };
  return emberAuth(
    {
      emailAndPassword: { enabled: true },
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      rateLimit: { enabled: false },
      user,
      databaseHooks: { session: { create: {} } },
      plugins: [organization(given), writer],
    },
    shards ? withTestShards(settings, { shards, placeKey: ORG_STRIPE_PLACE_KEY }) : settings,
  );
}
/** The emails `afterDelete` ran for. */
export const deleted: string[] = [];

export const initWrites = { one: build("AUTH_INIT_WRITES_ONE"), four: build("AUTH_INIT_WRITES_FOUR", INIT_WRITES_SHARDS) };
export const InitWritesOneAuth = initWrites.one.Auth;
export const InitWritesFourAuth = initWrites.four.Auth;
