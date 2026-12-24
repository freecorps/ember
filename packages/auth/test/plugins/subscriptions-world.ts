/**
 * #235 slice 6 (`subscriptions.test.ts`): an app that copies its organizations' Stripe subscriptions into their shards
 * (`ember.replicate.subscription`), at one Auth DO and at N = 4, with the outbox the generated entry wraps it in. The app
 * side is `ember/triggers.ts`'s: a trigger on `auth:subscription`, which writes down each change it saw.
 */
import { stripe } from "@better-auth/stripe";
import { authOutbox } from "@freecorps/ember-runtime";
import { defineTriggers } from "@freecorps/ember-server";
import { organization } from "better-auth/plugins";
import { authReplicaSpec } from "../../src/codegen.ts";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuth } from "../../src/worker.ts";
import { ORIGIN, PRICE_PRO, stripeClient } from "./auth.config.ts";

export const SUBS_SHARDS = 4;
export const SUBS_PLACE_KEY = "6b".repeat(32);
export const SUBS_SECRET = "whsec_test_ember_subscriptions";

const config = {
  emailAndPassword: { enabled: true },
  baseURL: ORIGIN,
  trustedOrigins: [ORIGIN],
  rateLimit: { enabled: false },
  plugins: [
    organization(),
    stripe({
      stripeClient,
      stripeWebhookSecret: SUBS_SECRET,
      organization: { enabled: true },
      subscription: { enabled: true, plans: [{ name: "pro", priceId: PRICE_PRO }], authorizeReference: async () => true },
    }),
  ],
  ember: { replicate: { organization: true, subscription: { indexes: { by_status_plan: ["status", "plan"] } } } },
};
const outbox = authOutbox({ fn: "no:sync", replicate: authReplicaSpec(config as never, { project: "plug-subs" })!, replication: { backoffBaseMs: 20, backoffMaxMs: 100 } });
export const subsReplicas = outbox.replicas!;
export const subsOne = emberAuth(config as never, { project: "plug-subs", binding: "AUTH_SUBS_ONE" });
export const SubsOneAuth = outbox.wrap(subsOne.Auth);
export const subsFour = emberAuth(config as never, withTestShards({ project: "plug-subs", binding: "AUTH_SUBS_FOUR" }, { shards: SUBS_SHARDS, placeKey: SUBS_PLACE_KEY }));
export const SubsFourAuth = outbox.wrap(subsFour.Auth);

export const subsTriggers = defineTriggers({
  "auth:subscription": (ctx, change) => {
    const [was, is] = [change.oldDoc, change.newDoc] as Array<Record<string, unknown> | null>;
    ctx.db.insert("subscriptionLog" as never, { reference: (is ?? was)!.referenceId, change: [change.operation, was?.status ?? null, is?.status ?? null, is?.cancelAtPeriodEnd ?? null] } as never);
  },
});
