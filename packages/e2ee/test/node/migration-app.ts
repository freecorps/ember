/**
 * The app of the migration tests over the real engine (`emberTest`): an org `acme` (owner ana, admin of the chain;
 * member bob) with its org scope, a `notes` table (`optional`, files, `scope-aes-gcm` + `hpke-x25519`), a `projects`
 * table sealed per project (`project:<id>` scopes, created with `createScopes`), the
 * `E2eeMigrations` functions in module `mig` with a workpool for the server-side steps, and the client runner's
 * transport over the harness.
 */
import { actionGeneric, anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, defineTriggers, e2eeClientManifest, internalActionGeneric, internalMutationGeneric, makeFunctionReference, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { e2eeFileRefValidator } from "../../src/files.ts";
import { emberTest } from "@freecorps/ember-testing";
import { Workpool, workpool } from "@freecorps/ember-workpool";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { deriveScopeKeys, E2eeKeyring, newScopeSecret, scopePublicKey, sealForMembers } from "../../src/keys.ts";
import { E2eeMigrations, type E2eeMigrationTransport } from "../../src/migrations.ts";
import { collectSigchainPages, signLink, verifyOrgSigchain, type OrgEvent, type SigchainPage, type SigchainPin } from "../../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, signer } from "../chains.ts";

export const ORG = { shard: "org:acme" };

let microSeq = 0;
/**
 * Microseconds to add to an id's millisecond: compact storage keeps one document per µs of a table, and two ids that a
 * test makes in one millisecond are otherwise the same µs (`DocumentExists { slot: true }`).
 */
export const nextMicro = () => microSeq++ % 1000;

/** `emberTest`'s calls, by reference built from a name (`makeFunctionReference`): untyped args and results. */
export type LooseHarness = {
  query(ref: unknown, args?: unknown, o?: unknown): Promise<unknown>;
  mutation(ref: unknown, args?: unknown, o?: unknown): Promise<unknown>;
  action(ref: unknown, args?: unknown, o?: unknown): Promise<unknown>;
};
const GLOBAL = { shard: "global:main" };

const replicas = [
  { name: "auth:organization", source: "auth", idType: "string" as const, fields: [{ name: "name", type: "string" as const, optional: false }], indexes: [] },
  {
    name: "auth:member",
    source: "auth",
    idType: "string" as const,
    fields: [
      { name: "userId", type: "string" as const, optional: false },
      { name: "organizationId", type: "string" as const, optional: false },
      { name: "role", type: "string" as const, optional: false },
    ],
    indexes: [{ name: "by_userId", fields: ["userId"] }],
  },
];

/**
 * `epochGuard`: the app installs PR 6's `E2ee.epochTriggers(schema)` (every write to `notes` checked against the epoch).
 * `commitHook`: runs inside the server-side `commit` mutation, before it writes (#203: a write that conflicts, a job
 * paused in between, a commit that throws). A `vault` table (#203) holds `E2eeFileRef`s: `doc` (a reference only),
 * `either` (a bare `v.file()` or a reference) and `plain` (a bare `v.file()`).
 */
export async function migrationWorld(o: { wkms?: string[]; batchSize?: number; epochGuard?: boolean; commitHook?: (ctx: any, a: any) => void; audit?: boolean | "no-settle"; storage?: { unreferenced?: "keep"; fileIds?: "unique"; deleteInUse?: "allow" | "refuse" }; noCleanup?: () => boolean } = {}) {
  const app = defineApp(o.storage ? { storage: o.storage } : {}).use(e2eeComponent).use(workpool, { name: "pool" });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi; pool: never };
  const e2ee = new E2ee(components.e2ee);
  const schema = defineSchema({
    shards: { org: defineShard({ key: v.string() }) },
    tables: {
      notes: defineTable({ title: v.string(), body: v.string(), attachments: v.optional(v.array(v.file())), cover: v.optional(v.file()), tag: v.optional(v.string()) }).e2ee({
        mode: "optional",
        scope: "org",
        fields: ["title", "body", "attachments", "cover"],
        wkms: (o.wkms ?? ["scope-aes-gcm", "hpke-x25519"]) as never,
        blindIndexes: { title: { field: "title", normalize: "lowercase" } },
      }),
      projects: defineTable({ project: v.string(), title: v.string() }).e2ee({ mode: "optional", scope: { kind: "project", field: "project" }, fields: ["title"], wkms: ["scope-aes-gcm"] as never }),
      /** Encrypted `v.blob()` fields (blob-fields.md §10.8). */
      pages: defineTable({ title: v.string(), status: v.optional(v.string()), body: v.optional(v.blob()), maybe: v.optional(v.nullable(v.blob())) }).e2ee({
        mode: "optional",
        scope: "org",
        fields: ["title", "body", "maybe"],
        wkms: ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"] as never,
      }),
      vault: defineTable({ title: v.string(), doc: v.optional(e2eeFileRefValidator), either: v.optional(v.union(v.file(), e2eeFileRefValidator)), plain: v.optional(v.file()) }).e2ee({
        mode: "optional",
        scope: "org",
        fields: ["title", "doc", "either", "plain"],
        wkms: ["scope-aes-gcm", "hpke-x25519"] as never,
      }),
    },
  });
  const manifest = e2eeClientManifest(schema.manifest.tables as never, []);
  /** `audit`: what the app's audit log (`fakeAudit`, the shape of `@freecorps/ember-audit`'s lib) was asked to purge. */
  const auditCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const m = new E2eeMigrations(components.e2ee, {
    e2ee,
    manifest,
    module: "mig",
    pool: new Workpool(components.pool as never, { maxParallelism: 1 }) as never,
    ...(o.audit ? { audit: { redactTable: anyApi.fakeAudit!.redactTable, scrubArchives: anyApi.fakeAudit!.scrubArchives, settlePending: o.audit === "no-settle" ? undefined : anyApi.fakeAudit!.settlePending } } : {}),
  });
  const fns = m.functions();
  // emberTest calls only public actions from outside (the CLI's admin calls reach internal ones): public aliases.
  const handler = (f: unknown) => (f as { handler: (ctx: unknown, a: unknown) => unknown }).handler;
  const commit = fns.commit as unknown as { handler: (ctx: unknown, a: unknown) => unknown };
  const step = fns.step as unknown as { handler: (ctx: unknown, a: unknown) => unknown };
  const modules = {
    mig: o.commitHook
      ? {
          ...fns,
          /** `noCleanup`: the action is gone before it can delete what it stored. */
          step: internalActionGeneric({
            args: { name: v.string(), run: v.number(), seq: v.number() },
            handler: (ctx: any, a: any) => step.handler(o.noCleanup?.() ? { ...ctx, storage: { ...ctx.storage, delete: () => Promise.reject(new Error("the action died")) } } : ctx, a) as never,
          }),
          commit: internalMutationGeneric({
            args: { name: v.string(), run: v.number(), seq: v.number(), items: v.array(v.any()), cursor: v.string(), isDone: v.boolean(), processed: v.number() },
            handler: (ctx: any, a: any) => {
              o.commitHook!(ctx, a);
              return commit.handler(ctx, a) as never;
            },
          }),
        }
      : fns,
    pubfiles: {
      readBody: actionGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => handler(fns.readBody)(ctx, a) as never }),
      readFile: actionGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => handler(fns.readFile)(ctx, a) as never }),
      writeFile: actionGeneric({ args: { bytes: v.bytes(), sealed: v.boolean() }, handler: (ctx: any, a: any) => handler(fns.writeFile)(ctx, a) as never }),
      /** A file that the app stores itself. */
      own: actionGeneric({ args: { bytes: v.bytes() }, handler: (ctx: any, a: any) => ctx.storage.store(a.bytes) }),
      deleteFile: actionGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => handler(fns.deleteFile)(ctx, a) as never }),
      purgeAudit: actionGeneric({ args: { a: v.any() }, handler: (ctx: any, x: any) => handler(fns.purgeAudit)(ctx, x.a) as never }),
    },
    /** The component's job functions as they are (no `E2eeMigrations` around them): a job with no step chain. */
    dbg: {
      begin: mutationGeneric({ args: { a: v.any() }, handler: (ctx: any, x: any) => ctx.runMutation(components.e2ee.migrations.begin, x.a) }),
      checkpoint: mutationGeneric({ args: { a: v.any() }, handler: (ctx: any, x: any) => ctx.runMutation(components.e2ee.migrations.checkpoint, x.a) }),
    },
    chain: {
      appendOrg: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendOrgLink(ctx, x.link) }),
      appendUser: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      publish: mutationGeneric({ args: { boxes: v.any() }, handler: (ctx: any, x: any) => e2ee.publishKeyboxes(ctx, x.boxes) }),
      /** A page of the org chain's generation `chainGen` (`orgLinksOf` with `chainGen`, #195). */
      linksOf: queryGeneric({ args: { chainGen: v.optional(v.number()), fromSeq: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.orgLinksOf(ctx, "acme", { ...(x.chainGen ? { chainGen: x.chainGen } : {}), ...(x.fromSeq ? { fromSeq: x.fromSeq } : {}) }) }),
      /** The caller's keyboxes of generation `chainGen`, one page (`myKeyboxes`). */
      myBoxes: queryGeneric({ args: { chainGen: v.optional(v.number()), after: v.optional(v.any()) }, handler: (ctx: any, x: any) => e2ee.myKeyboxes(ctx, { ...(x.chainGen ? { chainGen: x.chainGen } : {}), ...(x.after ? { after: x.after } : {}) }) }),
    },
    notes: {
      insert: mutationGeneric({ args: { doc: v.any(), id: v.optional(v.string()) }, handler: (ctx: any, x: any) => (x.id ? ctx.db.insert("notes", x.doc, { id: x.id }) : ctx.db.insert("notes", x.doc)) }),
      patch: mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx: any, x: any) => ctx.db.patch(x.id, x.doc) }),
      get: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, x: any) => ctx.db.get(x.id) }),
      all: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("notes").collect() }),
      share: mutationGeneric({ args: { docId: v.string(), grant: v.any() }, handler: (ctx: any, x: any) => e2ee.share(ctx, { table: "notes", docId: x.docId, grant: x.grant }) }),
      item: queryGeneric({ args: { docId: v.string() }, handler: (ctx: any, x: any) => e2ee.itemWithGrants(ctx, { shard: "org:acme", table: "notes", docId: x.docId }) }),
      link: mutationGeneric({ args: { gid: v.string() }, handler: (ctx: any, x: any) => e2ee.openLink(ctx, { gid: x.gid }) }),
      grantList: queryGeneric({ args: { docId: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.grants.forItem, { orgId: "acme", item: { shard: "org:acme", table: "notes", docId: x.docId } }) }),
      grantRows: queryGeneric({ args: { docId: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.grants.version, { orgId: "acme", item: { shard: "org:acme", table: "notes", docId: x.docId } }) }),
    },
    fakeAudit: {
      redactTable: mutationGeneric({ args: { table: v.string(), mode: v.string(), fields: v.optional(v.array(v.string())), cursor: v.optional(v.union(v.string(), v.null())) }, handler: (_ctx: any, a: any) => (auditCalls.push({ fn: "redactTable", args: a }), { processed: 1, redacted: 1, deleted: 0, cursor: a.cursor ? null : "next", done: !!a.cursor }) }),
      settlePending: actionGeneric({ args: {}, handler: async () => (auditCalls.push({ fn: "settlePending", args: {} }), { settled: false }) }),
      scrubArchives: actionGeneric({ args: { table: v.string(), mode: v.string(), fields: v.optional(v.array(v.string())), cursor: v.optional(v.union(v.string(), v.null())) }, handler: async (_ctx: any, a: any) => (auditCalls.push({ fn: "scrubArchives", args: a }), { scanned: 1, rewritten: 1, removed: 0, rows: 1, cursor: null, done: true }) }),
    },
    vault: {
      insert: mutationGeneric({ args: { doc: v.any(), id: v.optional(v.string()) }, handler: (ctx: any, x: any) => (x.id ? ctx.db.insert("vault", x.doc, { id: x.id }) : ctx.db.insert("vault", x.doc)) }),
      get: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, x: any) => ctx.db.get(x.id) }),
      all: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("vault").collect() }),
    },
    pages: {
      insert: mutationGeneric({ args: { doc: v.any(), id: v.optional(v.string()) }, handler: (ctx: any, x: any) => ctx.db.insert("pages", x.doc, ...(x.id ? [{ id: x.id }] : [])) }),
      patch: mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx: any, x: any) => ctx.db.patch(x.id, x.doc) }),
      /** A new page with the body of `from` (sealed by the caller: `doc` has the envelope, for `id`). */
      copy: mutationGeneric({ args: { from: v.string(), doc: v.any(), id: v.string() }, handler: (ctx: any, x: any) => ctx.db.insert("pages", { ...x.doc, body: ctx.db.get(x.from).body }, { id: x.id }) }),
      get: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, x: any) => ctx.db.get(x.id) }),
      all: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("pages").collect() }),
      share: mutationGeneric({ args: { docId: v.string(), grant: v.any() }, handler: (ctx: any, x: any) => e2ee.share(ctx, { table: "pages", docId: x.docId, grant: x.grant }) }),
      item: queryGeneric({ args: { docId: v.string() }, handler: (ctx: any, x: any) => e2ee.itemWithGrants(ctx, { shard: "org:acme", table: "pages", docId: x.docId }) }),
    },
    projects: {
      insert: mutationGeneric({ args: { doc: v.any() }, handler: (ctx: any, x: any) => ctx.db.insert("projects", x.doc) }),
      all: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("projects").collect() }),
    },
  };
  const triggers = o.epochGuard ? defineTriggers(e2ee.epochTriggers(schema) as never) : undefined;
  const t = emberTest({ schema, modules, app, replicas, ...(triggers ? { triggers } : {}), now: Date.now() });
  await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme" }], ORG);
  await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", organizationId: "acme", role: "owner" }, { id: "m2", userId: "bob", organizationId: "acme", role: "member" }, { id: "m3", userId: "cy", organizationId: "acme", role: "member" }], ORG);
  const ana = makeUser("ana");
  const bob = makeUser("bob");
  const cy = makeUser("cy");
  const org = makeOrg("acme", ana);
  /** The harness as `user`, loosely typed (the app's functions are reached by name here). */
  const as = (user: string) => t.withIdentity({ subject: user }) as unknown as LooseHarness;
  for (const u of [ana, bob, cy]) for (const l of u.chain) await as(u.id).mutation(anyApi.chain.appendUser as never, { link: l } as never, GLOBAL as never);
  await t.syncReplicas();
  for (const u of [ana, bob, cy]) append(org.chain, "org", "acme", memberKey(u), [signer(ana.master)]);
  const secrets = new Map<number, Uint8Array>();
  const ref = (epoch: number) => ({ orgId: "acme", chainGen: 1, scope: "org:acme", epoch });
  {
    const s = newScopeSecret();
    secrets.set(1, s);
    append(org.chain, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s, "x25519", ref(1)) }, [signer(ana.master)]);
  }
  for (const l of org.chain) await as("ana").mutation(anyApi.chain.appendOrg as never, { link: l } as never, ORG as never);
  const verify = () => verifyOrgSigchain(org.chain, { orgId: "acme" });
  const verified = verify();
  await as("ana").mutation(anyApi.chain.publish as never, { boxes: await sealForMembers(verified, { scope: "org:acme", epoch: 1, secret: secrets.get(1)! }) } as never, ORG as never);
  const kems = new Map<number, "x25519" | "x-wing">();
  /** The secrets of the `project:<id>` scopes `createScopes` made (epoch 1 each), in every `keyring()`. */
  const scopeSecrets = new Map<string, Uint8Array>();
  const scopeRef = (scope: string) => ({ orgId: "acme", chainGen: 1, scope, epoch: 1 });
  const keyring = () => {
    const k = new E2eeKeyring();
    for (const [epoch, s] of secrets) k.addScope(ref(epoch), s, kems.get(epoch) ?? "x25519");
    for (const [scope, s] of scopeSecrets) k.addScope(scopeRef(scope), s, "x25519");
    return k;
  };
  const hpkeSecret = (epoch = 1) => deriveScopeKeys(secrets.get(epoch)!, "x25519", ref(epoch)).secretKey;
  /** The runner's transport: the app's `mig:*` functions, as `who` (ana, the chain admin, by default). */
  const transport = (who = "ana", log?: string[]): E2eeMigrationTransport => ({
    query: (fn, args) => (log?.push(`q ${fn}`), as(who).query(makeFunctionReference(fn) as never, args as never, ORG as never)),
    mutation: (fn, args) => (log?.push(`m ${fn}`), as(who).mutation(makeFunctionReference(fn) as never, args as never, ORG as never)),
    action: (fn, args) => (log?.push(`a ${fn}`), as(who).action(makeFunctionReference(fn.replace(/^mig:/, "pubfiles:")) as never, args as never, ORG as never)),
  });
  /** The operator's pin: the chain as it was set up (what a key file carries; the runner refuses an unpinned chain). */
  const pin = verified.pin;
  /**
   * The org's chain as the server serves it (with the runner's own `legacy_import`s), verified against the pin. A
   * signed weakening policy change is confirmed (the operator's decision, out of the runner's scope).
   */
  const serverOrg = async (o: { pin?: SigchainPin | null } = {}) => {
    const got = await collectSigchainPages("org", async (fromSeq) => (await as("ana").query(makeFunctionReference("mig:orgLinks") as never, { fromSeq } as never, ORG as never)) as SigchainPage | null);
    const opts = { orgId: "acme", ...(o.pin === null ? {} : { pin: o.pin ?? pin }) };
    const v = verifyOrgSigchain(got!.links, opts);
    if (v.status !== "policyChanged" || !v.policyChange) return v;
    const c = v.policyChange as unknown as { chainGen: number; seq: number; hash: Uint8Array };
    return verifyOrgSigchain(got!.links, { ...opts, acceptPolicyChange: { chainGen: c.chainGen, seq: c.seq, hash: c.hash } });
  };
  /** An admin-signed org event at the SERVER's head (the runners append their own `legacy_import`s too). */
  const appendOrg = async (event: OrgEvent) => {
    const head = (await serverOrg()).state;
    const link = signLink({ chain: "org", entity: "acme", chainGen: head.chainGen, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event, signers: [signer(ana.master)] });
    await as("ana").mutation(anyApi.chain.appendOrg as never, { link } as never, ORG as never);
    return link;
  };
  /** A new epoch of the org scope (`kem`: x25519 or x-wing), its secret kept for the keyring. */
  const rotate = async (kem: "x25519" | "x-wing" = "x25519") => {
    const epoch = secrets.size + 1;
    const s = newScopeSecret();
    secrets.set(epoch, s);
    kems.set(epoch, kem);
    await appendOrg({ type: "rotate_org_epoch", epoch, publicKey: scopePublicKey(s, kem, ref(epoch)) });
    return epoch;
  };
  /**
   * `create_scope` links for `scopes` (each at epoch 1, its secret kept for the keyring), signed in a row from the
   * server's head (one chain read for all of them).
   */
  const createScopes = async (scopes: readonly string[]) => {
    const st = (await serverOrg()).state;
    let head = { seq: st.seq, hash: st.head as Uint8Array };
    for (const scope of scopes) {
      const s = newScopeSecret();
      scopeSecrets.set(scope, s);
      const link = signLink({ chain: "org", entity: "acme", chainGen: st.chainGen, seq: head.seq + 1, prevHash: head.hash, time: Date.now(), event: { type: "create_scope", scope, epoch: 1, publicKey: scopePublicKey(s, "x25519", scopeRef(scope)), corporate: false }, signers: [signer(ana.master)] });
      const h = (await as("ana").mutation(anyApi.chain.appendOrg as never, { link } as never, ORG as never)) as { seq: number; hash: Uint8Array };
      head = { seq: h.seq, hash: h.hash };
    }
  };
  const api = {
    mig: (name: string) => makeFunctionReference(`mig:${name}`) as never,
    notes: anyApi.notes as Record<string, never>,
    projects: anyApi.projects as Record<string, never>,
    vault: anyApi.vault as Record<string, never>,
    pages: anyApi.pages as Record<string, never>,
  };
  return { t, as, ana, bob, cy, org, e2ee, components, manifest, secrets, ref, rotate, appendOrg, createScopes, verify, serverOrg, pin, keyring, hpkeSecret, transport, api, schema, auditCalls };
}

export type MigrationWorld = Awaited<ReturnType<typeof migrationWorld>>;
