/**
 * The workerd test app: the e2ee component with a real Better Auth Durable Object (organization plugin, replicated
 * into each org shard), the `auth:member` triggers, an `.e2ee()` table, and the app functions a real app writes over
 * the `E2ee` helper. The compromised server of the tests edits the Shard DO's SQLite directly (attacks.test.ts), past
 * every check these functions make. PR 4: the pairing channel (`pairingChannel()`, feature `ephemeral`) and the vault
 * functions over `user_vaults` (pairing.test.ts).
 */
import { authReplicaSpec, defineAuth } from "@freecorps/ember-auth";
import { emberAuth } from "@freecorps/ember-auth/worker";
import { authOutbox, createEmberWorker } from "@freecorps/ember-runtime";
import { anyComponents, defineApp, defineSchema, defineShard, defineTable, defineTriggers, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { organization } from "better-auth/plugins";
import { e2eeAuthTriggers } from "../../src/auth.ts";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { pairingChannel } from "../../src/pairing.ts";

export { Shard } from "@freecorps/ember-runtime";

const authConfig = defineAuth({
  emailAndPassword: { enabled: true },
  plugins: [organization({ async sendInvitationEmail() {} })],
  ember: { replicate: { organization: true } },
});
const outbox = authOutbox({
  shard: "global:main",
  replicate: authReplicaSpec(authConfig, { project: "e2ee-it" })!,
  replication: { backoffBaseMs: 20, backoffMaxMs: 100 },
});
const auth = emberAuth(authConfig, { project: "e2ee-it", onUserChange: outbox.onUserChange });
export const Auth = outbox.wrap(auth.Auth);

const component = anyComponents.e2ee as E2eeComponentApi;
const e2ee = new E2ee(component);

export const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    messages: defineTable({ subject: v.string(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["subject", "body"] }),
  },
});

type Ctx = Parameters<E2ee["appendOrgLink"]>[0];
const m = (handler: (ctx: Ctx, a: Record<string, unknown>) => unknown, args: Record<string, ReturnType<typeof v.any>> = {}) => mutationGeneric({ args, handler: handler as never });
const q = (handler: (ctx: Ctx, a: Record<string, unknown>) => unknown, args: Record<string, ReturnType<typeof v.any>> = {}) => queryGeneric({ args, handler: handler as never });
const any = v.any();

export const functions = {
  chain: {
    appendOrg: m((ctx, a) => e2ee.appendOrgLink(ctx, a.link as never), { link: any }),
    orgLinks: q((ctx, a) => e2ee.orgLinks(ctx, a.fromSeq ? { fromSeq: a.fromSeq as number } : {}), { fromSeq: v.optional(v.number()) }),
    appendUser: m((ctx, a) => e2ee.appendUserLink(ctx, a.link as never), { link: any }),
    userLinks: q((ctx, a) => e2ee.userLinks(ctx, a.userId as string), { userId: any }),
    pending: q((ctx) => e2ee.pendingRevocations(ctx)),
    /** The server's (untrusted) reading of the org: what a compromised server can say anything in. */
    state: q((ctx) => ctx.runQuery(component.org.state, { orgId: e2ee.orgId(ctx) })),
    devices: q((ctx, a) => ctx.runQuery(component.directory.devices, { userId: a.userId }), { userId: any }),
    user: q((ctx, a) => ctx.runQuery(component.directory.user, { userId: a.userId }), { userId: any }),
  },
  keys: {
    publish: m((ctx, a) => e2ee.publishKeyboxes(ctx, a.boxes as never), { boxes: any }),
    mine: q((ctx) => e2ee.myKeyboxes(ctx)),
  },
  msgs: {
    insert: m((ctx, a) => (ctx.db as { insert(t: string, d: unknown, o: unknown): unknown }).insert("messages", { _e2ee: a._e2ee }, { id: a.id }), { id: any, _e2ee: any }),
    replace: m((ctx, a) => (ctx.db as { replace(id: unknown, d: unknown): unknown }).replace(a.id, { _e2ee: a._e2ee }), { id: any, _e2ee: any }),
  },
  vault: {
    slots: q((ctx) => e2ee.vaultSlots(ctx)),
    put: m((ctx, a) => e2ee.putVaultSlots(ctx, a.slots as never), { slots: any }),
  },
  share: {
    create: m((ctx, a) => e2ee.share(ctx, { table: "messages", docId: a.docId as string, grant: a.grant as never }), { docId: any, grant: any }),
    item: q((ctx, a) => e2ee.itemWithGrants(ctx, { shard: a.shard as string, table: "messages", docId: a.docId as string, target: a.target as string }), { shard: any, docId: any, target: any }),
    revoke: m((ctx, a) => e2ee.revokeGrant(ctx, a.gid as string), { gid: any }),
    link: m((ctx, a) => e2ee.openLink(ctx, { gid: a.gid as string }), { gid: any }),
  },
};

export const triggers = defineTriggers(e2eeAuthTriggers(component) as never);
export const app = defineApp({ channels: { "e2ee-pair:*": pairingChannel() } }).use(e2eeComponent);

export default createEmberWorker({ schema, functions, app, auth, replicas: outbox.replicas, triggers });
