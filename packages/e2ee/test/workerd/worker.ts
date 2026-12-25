/**
 * The workerd test app: the e2ee component with a real Better Auth Durable Object (organization plugin, replicated
 * into each org shard), the `auth:member` triggers, an `.e2ee()` table, and the app functions a real app writes over
 * the `E2ee` helper. The compromised server of the tests edits the Shard DO's SQLite directly (attacks.test.ts), past
 * every check these functions make. PR 4: the pairing channel (`pairingChannel()`, feature `ephemeral`) and the vault
 * functions over `user_vaults` (pairing.test.ts).
 */
import { authReplicaSpec, defineAuth } from "@freecorps/ember-auth";
import { emberAuth } from "@freecorps/ember-auth/worker";
import { authOutbox, createEmberWorker, type EmberWorker } from "@freecorps/ember-runtime";
import { anyComponents, defineApp, defineSchema, defineShard, defineTable, defineTriggers, mutationGeneric, queryGeneric, v, type ArgsValidator } from "@freecorps/ember-server";
import { organization } from "better-auth/plugins";
import { e2eeAuthTriggers } from "../../src/auth.ts";
import { E2ee, e2eeComponent, E2EE_MIN_RESET_DELAY_MS, type E2eeComponentApi } from "../../src/component.ts";
import { DurableObject } from "cloudflare:workers";
import { createReferenceWitness, sqlWitnessStorage, witnessHttpHandler } from "../../src/kt/witness.ts";
import { KT_IDP_KEYS, KT_WITNESS_KEYS } from "./kt-fixtures.ts";
import { ktGossipChannel } from "../../src/kt/gossip.ts";
import { pairingChannel } from "../../src/pairing.ts";
import { e2eeFileRefValidator } from "../../src/files.ts";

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
/** A second install with Key Transparency on (test/workerd/kt.test.ts): the attack suite's install stays as it was. */
const ktComponent = anyComponents.e2eeKt as E2eeComponentApi;
const ktE2ee = new E2ee(ktComponent, { recentAuth: () => true });
/** A third install with the `orgResetWithoutQuorum` valve (attacks.test.ts, #195: the signed veto). */
const valveComponent = anyComponents.e2eeValve as E2eeComponentApi;
const valve = new E2ee(valveComponent);

const page = { title: v.string(), status: v.optional(v.string()), body: v.optional(v.blob()), maybe: v.optional(v.nullable(v.blob())) };
export const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    messages: defineTable({ subject: v.string(), body: v.string(), note: v.optional(v.string()), pinned: v.optional(v.boolean()) }).e2ee({ mode: "required", scope: "org", fields: ["subject", "body", "note"] }),
    /** PR 8 (files.test.ts): a document holding an encrypted file's reference (its id lands in `_e2ee.files`). */
    docs: defineTable({ title: v.string(), file: e2eeFileRefValidator }).e2ee({ mode: "required", scope: "org", fields: ["title", "file"] }),
    /** blobs.test.ts: encrypted bodies. */
    pages: defineTable(page).e2ee({ mode: "required", scope: "org", fields: ["title", "body", "maybe"] }),
  },
  unfinishedSealedBlobs: true,
});

type Ctx = Parameters<E2ee["appendOrgLink"]>[0];
const m = (handler: (ctx: Ctx, a: Record<string, unknown>) => unknown, args: ArgsValidator = {}) => mutationGeneric({ args, handler: handler as never });
const q = (handler: (ctx: Ctx, a: Record<string, unknown>) => unknown, args: ArgsValidator = {}) => queryGeneric({ args, handler: handler as never });
const any = v.any();
const optionalNumber = v.optional(v.number());

export const functions = {
  chain: {
    appendOrg: m((ctx, a) => e2ee.appendOrgLink(ctx, a.link as never), { link: any }),
    orgLinks: q((ctx, a) => e2ee.orgLinks(ctx, a.fromSeq ? { fromSeq: a.fromSeq as number } : {}), { fromSeq: optionalNumber }),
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
  /** dashboard.test.ts: a migration job of this shard (what `E2eeMigrations.start` records), to drive from the screen. */
  jobs: {
    begin: m((ctx, a) => ctx.runMutation(component.migrations.begin, { orgId: e2ee.orgId(ctx), name: `${a.table}:rekey`, direction: "rekey", table: a.table, side: "client" }), { table: any }),
    status: q((ctx, a) => ctx.runQuery(component.migrations.status, { name: a.name }), { name: any }),
  },
  msgs: {
    insert: m((ctx, a) => (ctx.db as { insert(t: string, d: unknown, o: unknown): unknown }).insert("messages", { _e2ee: a._e2ee }, { id: a.id }), { id: any, _e2ee: any }),
    replace: m((ctx, a) => (ctx.db as { replace(id: unknown, d: unknown): unknown }).replace(a.id, { _e2ee: a._e2ee }), { id: any, _e2ee: any }),
    get: q((ctx, a) => (ctx.db as { get(id: unknown): unknown }).get(a.id), { id: any }),
  },
  kt: {
    appendOrg: m((ctx, a) => ktE2ee.appendOrgLink(ctx, a.link as never), { link: any }),
    orgLinks: q((ctx) => ktE2ee.orgLinks(ctx)),
    appendUser: m((ctx, a) => ktE2ee.appendUserLink(ctx, a.link as never), { link: any }),
    userLinks: q((ctx, a) => ktE2ee.userLinks(ctx, a.userId as string), { userId: any }),
    orgProof: q((ctx, a) => ktE2ee.ktOrgProof(ctx, a.fromSize !== undefined ? { fromSize: a.fromSize as number } : {}), { fromSize: optionalNumber }),
    userProof: q((ctx, a) => ktE2ee.ktUserProof(ctx, a.userId as string, a.fromSize !== undefined ? { fromSize: a.fromSize as number } : {}), { userId: any, fromSize: optionalNumber }),
    submission: q((ctx, a) => ktE2ee.ktSubmission(ctx, a.logId as string, a.fromSize as number), { logId: any, fromSize: any }),
    sth: q((ctx, a) => ctx.runQuery(ktComponent.kt.sth, { logId: a.logId }), { logId: any }),
  },
  valve: {
    appendOrg: m((ctx, a) => valve.appendOrgLink(ctx, a.link as never), { link: any }),
    orgLinks: q((ctx) => valve.orgLinks(ctx)),
    veto: m((ctx) => valve.vetoOrgReset(ctx)),
    vetoSigned: m((ctx, a) => valve.vetoOrgReset(ctx, a.veto as never), { veto: any }),
    pendingReset: q((ctx) => valve.orgPendingReset(ctx)),
    pending: q((ctx) => ctx.runQuery(valveComponent.revocations.pending, { orgId: valve.orgId(ctx) })),
  },
  vault: {
    slots: q((ctx) => e2ee.vaultSlots(ctx)),
    put: m((ctx, a) => e2ee.putVaultSlots(ctx, a.slots as never), { slots: any }),
  },
  files: {
    generateUploadUrl: m((ctx, a) => (ctx as unknown as { storage: { generateUploadUrl(o: unknown): unknown } }).storage.generateUploadUrl(a), { contentType: any, size: any, sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) }),
    insert: m((ctx, a) => (ctx.db as { insert(t: string, d: unknown, o: unknown): unknown }).insert("docs", { _e2ee: a._e2ee }, { id: a.id }), { id: any, _e2ee: any }),
    remove: m((ctx, a) => (ctx.db as { delete(id: unknown): void }).delete(a.id), { id: any }),
    get: q((ctx, a) => (ctx.db as { get(id: unknown): unknown }).get(a.id), { id: any }),
    url: q((ctx, a) => (ctx as unknown as { storage: { getUrl(id: unknown): unknown } }).storage.getUrl(a.id), { id: any }),
    share: m((ctx, a) => e2ee.share(ctx, { table: "docs", docId: a.docId as string, grant: a.grant as never }), { docId: any, grant: any }),
    item: q((ctx, a) => e2ee.itemWithGrants(ctx, { shard: a.shard as string, table: "docs", docId: a.docId as string, target: a.target as string }), { shard: any, docId: any, target: any }),
  },
  pages: {
add: mutationGeneric({ args: { id: v.optional(v.id("pages")), ...page }, e2ee: { table: "pages" }, handler: ((ctx: any, { id, ...doc }: Record<string, unknown>) => ctx.db.insert("pages", doc, { id })) as never }),
    edit: mutationGeneric({ args: { id: v.id("pages"), ...page }, e2ee: { table: "pages" }, handler: ((ctx: any, { id, ...doc }: Record<string, unknown>) => ctx.db.patch(id, doc)) as never }),
    get: q((ctx, a) => (ctx.db as { get(id: unknown): unknown }).get(a.id), { id: any }),
    url: q((ctx, a) => (ctx as unknown as { blobs: { url(ref: unknown): unknown } }).blobs.url(a.ref), { ref: any }),
    share: m((ctx, a) => e2ee.share(ctx, { table: "pages", docId: a.docId as string, grant: a.grant as never }), { docId: any, grant: any }),
    item: q((ctx, a) => e2ee.itemWithGrants(ctx, { shard: a.shard as string, table: "pages", docId: a.docId as string, target: a.target as string }), { shard: any, docId: any, target: any }),
  },
  share: {
    create: m((ctx, a) => e2ee.share(ctx, { table: "messages", docId: a.docId as string, grant: a.grant as never }), { docId: any, grant: any }),
    item: q((ctx, a) => e2ee.itemWithGrants(ctx, { shard: a.shard as string, table: "messages", docId: a.docId as string, target: a.target as string }), { shard: any, docId: any, target: any }),
    revoke: m((ctx, a) => e2ee.revokeGrant(ctx, a.gid as string), { gid: any }),
    link: m((ctx, a) => e2ee.openLink(ctx, { gid: a.gid as string }), { gid: any }),
  },
};

export const triggers = defineTriggers({ "auth:member": [e2eeAuthTriggers(component)["auth:member"], e2eeAuthTriggers(valveComponent)["auth:member"]] } as never);
export const app = defineApp({ channels: { "e2ee-pair:*": pairingChannel(), "e2ee-kt:*": ktGossipChannel() } })
  .use(e2eeComponent)
  .use(e2eeComponent, { name: "e2eeKt", config: { allowUserRecoveryReset: true, kt: { batchDelayMs: 20, idpKeys: KT_IDP_KEYS } } })
  .use(e2eeComponent, { name: "e2eeValve", config: { orgResetWithoutQuorum: { delayMs: E2EE_MIN_RESET_DELAY_MS } } });

/**
 * The independent witness, in its own Durable Object with its own SQLite (`sqlWitnessStorage`): nothing it stores is
 * reachable from the app's shards. In production it runs in another Worker / account; here a DO of the test Worker
 * stands in (separate storage, reached only over its `fetch`).
 */
export class Witness extends DurableObject {
  private readonly handler: (req: Request) => Promise<Response>;
  private readonly storage: ReturnType<typeof sqlWitnessStorage>;
  /** One cosigning handler per witness id (its base path and key). */
  private readonly cosigning = new Map<string, (req: Request) => Promise<Response>>();
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.storage = sqlWitnessStorage(ctx.storage.sql, <T>(fn: () => T) => ctx.storage.transactionSync(fn));
    this.handler = witnessHttpHandler(createReferenceWitness({ storage: this.storage, idpKeys: KT_IDP_KEYS }), { allowAnySubmitter: true });
  }
  /** `/cosign/<id>/…`: the same witness with its own key (`KT_WITNESS_KEYS[id]`): cosigned heads, signed policy. */
  override fetch(req: Request): Promise<Response> {
    const m = /^\/cosign\/(w[0-9])\//.exec(new URL(req.url).pathname);
    if (!m) return this.handler(req);
    const id = m[1]!;
    const key = KT_WITNESS_KEYS[id]!;
    let handler = this.cosigning.get(id);
    if (!handler) {
      handler = witnessHttpHandler(createReferenceWitness({ storage: this.storage, idpKeys: KT_IDP_KEYS, witnessId: id, witnessKey: { suite: key.suite, secretKey: key.secretKey } }), { base: `/cosign/${id}`, allowAnySubmitter: true });
      this.cosigning.set(id, handler);
    }
    return handler(req);
  }
}

// A copy of `fromInternet` in examples/_testing/edge.ts (a package does not depend on the examples): keep the two alike.
/** RFC 2544's benchmark range, 198.18.0.0/15: 2^17 addresses. */
const RANGE = 0x20000;
/** The next address's offset in the range; drawn at the first request (not at module load, where workerd restricts randomness). */
let next: number | undefined;
/**
 * As Cloudflare's edge (#285): every request carries `cf-connecting-ip`, the address Better Auth's rate limiter keys on
 * (on by default in a deployed app). A request without one gets a fresh address in 198.18.0.0/15, starting at a random
 * point each run: each request is its own simulated client, so the limiter runs on every auth request without one
 * test's sign-ups counting against another's, or a previous run's.
 */
function fromInternet(request: Request): Request {
  if (request.headers.has("cf-connecting-ip")) return request;
  next ??= Math.floor(Math.random() * RANGE);
  const n = next;
  next = (next + 1) % RANGE;
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", `198.${18 + (n >> 16)}.${(n >> 8) & 255}.${n & 255}`);
  return new Request(request, { headers });
}
const worker = createEmberWorker({ schema, functions, app, auth, replicas: outbox.replicas, triggers });
export default { ...worker, fetch: (request, env, ctx) => worker.fetch(fromInternet(request), env, ctx) } satisfies EmberWorker;
