/**
 * #488 (`org-stripe.test.ts`): the organization plugin with `@better-auth/stripe`'s organization mode, at one Auth DO and
 * at N = 4. `orgLog` is the order things ran in: an app hook (`app <name>`), the registration of a user with their home
 * (`refAdd@<shard>`) and a call to Stripe (`stripe <method> <path>`, answered by the fake API: no network).
 */
import { env } from "cloudflare:workers";
import { stripe } from "@better-auth/stripe";
import { organization } from "better-auth/plugins";
import Stripe from "stripe";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuth } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";
import { stripeApi } from "./fakes.ts";

export const ORG_STRIPE_SHARDS = 4;
export const ORG_STRIPE_PLACE_KEY = "4d".repeat(32);
export const PRICE_SEAT = "price_seat_test";
export const orgLog: string[] = [];
/** Names a step to fail: an app hook (it throws), `refAdd` or `stripe`. */
export const orgFail: { at?: string | undefined } = {};

const stripeClient = new Stripe("sk_test_ember_org", {
  httpClient: Stripe.createFetchHttpClient((async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    orgLog.push(`stripe ${request.method} ${new URL(request.url).pathname}`);
    if (orgFail.at === "stripe") return Response.json({ error: { type: "api_error", message: "test: Stripe fails" } }, { status: 500 });
    return stripeApi.fetch(request);
  }) as typeof fetch),
  maxNetworkRetries: 0,
});

/** The app's own hooks: Ember registers before the first three, Stripe's plugin adds itself to the other five. */
const HOOKS = ["beforeCreateOrganization", "beforeAddMember", "beforeAcceptInvitation", "afterAddMember", "afterRemoveMember", "afterAcceptInvitation", "afterUpdateOrganization", "beforeDeleteOrganization"] as const;
const appHook = (name: string) => async () => {
  orgLog.push(`app ${name}`);
  if (orgFail.at === name) throw new Error(`test: the app's ${name} fails`);
};

/** One config per Auth: at N = 1 the Stripe plugin sets its hooks on the app's own organization plugin (upstream). */
const config = (stripeFirst: boolean) => {
  const organizationHooks = Object.freeze(Object.fromEntries(HOOKS.map((h) => [h, appHook(h)])));
  const org = organization({ organizationHooks });
  const billing = stripe({
    stripeClient,
    stripeWebhookSecret: "whsec_test_ember_org",
    organization: { enabled: true },
    subscription: { enabled: true, plans: [{ name: "pro", priceId: "price_base_test", seatPriceId: PRICE_SEAT }], authorizeReference: async () => true },
  });
  return { organizationHooks, org, options: { emailAndPassword: { enabled: true }, baseURL: ORIGIN, trustedOrigins: [ORIGIN], rateLimit: { enabled: false }, plugins: stripeFirst ? [billing, org] : [org, billing] } };
};

export const orgStripeOne = emberAuth(config(false).options, { project: "plug-org-stripe", binding: "AUTH_ORG_STRIPE_ONE" });
export const OrgStripeOneAuth = orgStripeOne.Auth;

const four = config(true);
/** The hooks on the app's own organization plugin, and the ones the app gave it. */
export const appOrgHooks = (): { now: unknown; given: unknown } => ({ now: four.org.options.organizationHooks, given: four.organizationHooks });
export const orgStripeFour = emberAuth(four.options, withTestShards({ project: "plug-org-stripe", binding: "AUTH_ORG_STRIPE_FOUR" }, { shards: ORG_STRIPE_SHARDS, placeKey: ORG_STRIPE_PLACE_KEY }));
export const orgStripeShard = (k: number) => (k === 0 ? "auth" : `auth:${k}`);
export class OrgStripeFourAuth extends orgStripeFour.Auth {
  override async refAdd(m: Parameters<InstanceType<typeof orgStripeFour.Auth>["refAdd"]>[0]) {
    const ns = (env as unknown as { AUTH_ORG_STRIPE_FOUR: DurableObjectNamespace }).AUTH_ORG_STRIPE_FOUR;
    orgLog.push(`refAdd@${Array.from({ length: ORG_STRIPE_SHARDS }, (_, k) => k).find((k) => ns.idFromName(orgStripeShard(k)).equals(this.ctx.id))}`);
    if (orgFail.at === "refAdd") throw new Error("test: this Auth shard is down");
    return super.refAdd(m);
  }
}
