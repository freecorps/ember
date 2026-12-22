/**
 * #497 (`org-options.test.ts`): the organization plugin over options an app may give Better Auth and a copy breaks:
 * frozen ones, a getter, a class instance. Each at one Auth DO and at N = 4.
 */
import { organization } from "better-auth/plugins";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuth } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";
import { ORG_STRIPE_PLACE_KEY } from "./org-stripe.ts";

type Options = NonNullable<Parameters<typeof organization>[0]>;
type Invite = Parameters<NonNullable<Options["sendInvitationEmail"]>>[0];

export const ORG_OPTIONS_SHARDS = 4;
/** What ran, in order: `<sender> <email>` and `hook`. */
export const optionsLog: string[] = [];
/** The sender the getters answer with: changed between two requests. */
export const sender = { name: "first" };
const send = (name: string) => async (d: Invite) => void optionsLog.push(`${name} ${d.email}`);

/** State in a `#private` field, a method and an accessor of the class: only the instance itself has them. */
class PrivateOptions {
  #from = "private";
  async sendInvitationEmail(d: Invite) {
    optionsLog.push(`${this.#from} ${d.email}`);
  }
  get organizationHooks() {
    const from = this.#from;
    return { beforeCreateInvitation: async () => void optionsLog.push(`${from} hook`) };
  }
}

const shapes = {
  frozen: (): Options => Object.freeze({ sendInvitationEmail: send("frozen"), organizationHooks: Object.freeze({ beforeCreateInvitation: async () => void optionsLog.push("frozen hook") }) }),
  getter: (): Options => ({
    get sendInvitationEmail() {
      return send(sender.name);
    },
    get organizationHooks() {
      const name = sender.name;
      return { beforeCreateInvitation: async () => void optionsLog.push(`${name} hook`) };
    },
  }),
  instance: (): Options => new PrivateOptions(),
};
export type OrgShape = keyof typeof shapes;
export const orgShapes = Object.keys(shapes) as OrgShape[];

function build(shape: OrgShape, binding: string, shards?: number) {
  const options = shapes[shape]();
  // The app's plugin object, frozen with its options.
  const plugin = shape === "frozen" ? Object.freeze(organization(options)) : organization(options);
  const settings = { project: `plug-org-${shape}`, binding };
  const auth = emberAuth(
    { emailAndPassword: { enabled: true }, baseURL: ORIGIN, trustedOrigins: [ORIGIN], rateLimit: { enabled: false }, plugins: [plugin] },
    shards ? withTestShards(settings, { shards, placeKey: ORG_STRIPE_PLACE_KEY }) : settings,
  );
  return { auth, plugin, options, given: Object.getOwnPropertyDescriptors(options) };
}

export const orgOptions = {
  frozen: { one: build("frozen", "AUTH_ORG_FROZEN_ONE"), four: build("frozen", "AUTH_ORG_FROZEN_FOUR", ORG_OPTIONS_SHARDS) },
  getter: { one: build("getter", "AUTH_ORG_GETTER_ONE"), four: build("getter", "AUTH_ORG_GETTER_FOUR", ORG_OPTIONS_SHARDS) },
  instance: { one: build("instance", "AUTH_ORG_INSTANCE_ONE"), four: build("instance", "AUTH_ORG_INSTANCE_FOUR", ORG_OPTIONS_SHARDS) },
};
export const OrgFrozenOneAuth = orgOptions.frozen.one.auth.Auth;
export const OrgFrozenFourAuth = orgOptions.frozen.four.auth.Auth;
export const OrgGetterOneAuth = orgOptions.getter.one.auth.Auth;
export const OrgGetterFourAuth = orgOptions.getter.four.auth.Auth;
export const OrgInstanceOneAuth = orgOptions.instance.one.auth.Auth;
export const OrgInstanceFourAuth = orgOptions.instance.four.auth.Auth;
