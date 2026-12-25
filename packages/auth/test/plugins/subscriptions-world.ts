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
    organization({ teams: { enabled: true } }),
    stripe({
      stripeClient,
      stripeWebhookSecret: SUBS_SECRET,
      organization: { enabled: true },
      subscription: { enabled: true, plans: [{ name: "pro", priceId: PRICE_PRO }], authorizeReference: async () => true },
    }),
  ],
  ember: { replicate: { organization: true, subscription: { indexes: { by_status_plan: ["status", "plan"] } } } },
};
const outboxOf = (c: object) => authOutbox({ fn: "no:sync", replicate: authReplicaSpec(c as never, { project: "plug-subs" })!, replication: { backoffBaseMs: 20, backoffMaxMs: 100 } });
const outbox = outboxOf(config);
export const subsReplicas = outbox.replicas!;
/** What the bookmark of every Auth object of this file says: so many generations on (never back: the tests share the objects), and whether it can be read, or comes at all. */
export const bookmark = { by: 0, readable: true, silent: false };
/** `Auth` with that bookmark. Only these objects: the files of this project share one isolate. */
const withBookmark = <C extends abstract new (...args: any[]) => object>(Auth: C): C => {
  abstract class Read extends Auth {
    constructor(...args: any[]) {
      const { storage } = args[0] as DurableObjectState;
      const real = storage.getCurrentBookmark.bind(storage);
      storage.getCurrentBookmark = async () => {
        if (bookmark.silent) return new Promise<string>(() => {});
        if (!bookmark.readable) throw new Error("injected: no bookmark");
        const { by } = bookmark;
        return (await real()).replace(/^[0-9a-f]+/i, (g) => (parseInt(g, 16) + by).toString(16).padStart(g.length, "0"));
      };
      super(...args);
    }
  }
  return Read;
};
export const subsOne = emberAuth(config as never, { project: "plug-subs", binding: "AUTH_SUBS_ONE" });
export const SubsOneAuth = withBookmark(outbox.wrap(subsOne.Auth));
export const subsFour = emberAuth(config as never, withTestShards({ project: "plug-subs", binding: "AUTH_SUBS_FOUR" }, { shards: SUBS_SHARDS, placeKey: SUBS_PLACE_KEY }));
export const SubsFourAuth = withBookmark(outbox.wrap(subsFour.Auth));

/**
 * The same organizations with integer ids (#765, `serial-ids.test.ts`), which allow neither a copy of the subscriptions
 * nor N > 1. The app's shards have one set of replica tables: the ids' type is the same in both.
 */
const serialConfig = { ...config, plugins: [organization({ teams: { enabled: true } })], advanced: { database: { generateId: "serial" as const } }, ember: { replicate: { organization: true } } };
export const subsSerial = emberAuth(serialConfig as never, { project: "plug-subs", binding: "AUTH_SUBS_SERIAL" });
export const SubsSerialAuth = withBookmark(outboxOf(serialConfig).wrap(subsSerial.Auth));

export const subsTriggers = defineTriggers({
  "auth:member": (ctx, change) => {
    const [was, is] = [change.oldDoc, change.newDoc] as Array<Record<string, unknown> | null>;
    ctx.db.insert("memberLog" as never, { change: [change.operation, (is ?? was)!.id, (is ?? was)!.userId, is?.role ?? null] } as never);
  },
  "auth:subscription": (ctx, change) => {
    const [was, is] = [change.oldDoc, change.newDoc] as Array<Record<string, unknown> | null>;
    ctx.db.insert("subscriptionLog" as never, { reference: (is ?? was)!.referenceId, change: [change.operation, was?.status ?? null, is?.status ?? null, is?.cancelAtPeriodEnd ?? null] } as never);
  },
});
