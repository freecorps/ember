/**
 * The workerd test app of the data migrations (PR 7): the e2ee component (the org `acme` resolved by the helper's
 * options: no Better Auth here; the tests call through the admin API `as` a user), a workpool for the server-side
 * steps, R2 files, a `notes` table (`optional`, files, `scope-aes-gcm` + `hpke-x25519`) and a `vault` table
 * (`required`) the deploy guard plans a downgrade of.
 */
import { createEmberWorker } from "@freecorps/ember-runtime";
import { anyComponents, defineApp, defineSchema, defineShard, defineTable, defineTriggers, e2eeClientManifest, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { Workpool, workpool } from "@freecorps/ember-workpool";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { E2eeMigrations } from "../../src/migrations.ts";
import { e2eeFileRefValidator } from "../../src/files.ts";

export { Shard } from "@freecorps/ember-runtime";

const component = anyComponents.e2ee as E2eeComponentApi;
const e2ee = new E2ee(component, { orgId: () => "acme", role: (_ctx, userId) => (userId === "ana" ? "owner" : userId === "bob" ? "member" : null) });

export const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    notes: defineTable({ title: v.string(), body: v.string(), attachments: v.optional(v.array(v.file())), n: v.number() })
      .e2ee({ mode: "optional", scope: "org", fields: ["title", "body", "attachments"], wkms: ["scope-aes-gcm", "hpke-x25519"] })
      .index("by_n", ["n"]),
    vault: defineTable({ secret: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["secret"] }),
    /** Encrypted `v.blob()` fields (docs/design/blob-fields.md §10.8). */
    pages: defineTable({ title: v.string(), body: v.optional(v.blob()) }).e2ee({ mode: "optional", scope: "org", fields: ["title", "body"], wkms: ["scope-aes-gcm", "hpke-x25519"] }),
    /** #203: a field that holds a bare `v.file()` or an `E2eeFileRef`: the runners write `EMBERF2` there. */
    refs: defineTable({ title: v.string(), file: v.optional(v.union(v.file(), e2eeFileRefValidator)) }).e2ee({ mode: "optional", scope: "org", fields: ["title", "file"], wkms: ["scope-aes-gcm", "hpke-x25519"] })
      // Frozen 1 ms after they are written, for all but a data migration. (They leave for the archive only where a test says so.)
      .retain({ hot: 1, by: "_creationTime" }),
  },
});

export const manifest = e2eeClientManifest(schema.manifest.tables as never, []);
const migrations = new E2eeMigrations(component, { e2ee, manifest, module: "mig", pool: new Workpool(anyComponents.pool as never, { maxParallelism: 1 }) as never });

type Ctx = { db: { insert(t: string, d: unknown, o?: unknown): string; patch(id: string, d: unknown): void; get(id: string): unknown; query(t: string): { collect(): unknown[] } } };
const any = v.any();
export const functions = {
  mig: migrations.functions(),
  chain: {
    appendOrg: mutationGeneric({ args: { link: any }, handler: (ctx, a) => e2ee.appendOrgLink(ctx as never, a.link as never) }),
    publish: mutationGeneric({ args: { boxes: any }, handler: (ctx, a) => e2ee.publishKeyboxes(ctx as never, a.boxes as never) }),
  },
  notes: {
    insertMany: mutationGeneric({ args: { docs: v.array(any) }, handler: (ctx, a) => a.docs.map((d) => (ctx as unknown as Ctx).db.insert("notes", d)) }),
    patch: mutationGeneric({ args: { id: v.string(), doc: any }, handler: (ctx, a) => (ctx as unknown as Ctx).db.patch(a.id, a.doc) }),
    all: queryGeneric({ args: {}, handler: (ctx) => (ctx as unknown as Ctx).db.query("notes").collect() }),
  },
  refs: {
    insert: mutationGeneric({ args: { doc: any }, handler: (ctx, a) => (ctx as unknown as Ctx).db.insert("refs", a.doc) }),
    all: queryGeneric({ args: {}, handler: (ctx) => (ctx as unknown as Ctx).db.query("refs").collect() }),
  },
  pages: {
    insert: mutationGeneric({ args: { doc: any }, handler: (ctx, a) => (ctx as unknown as Ctx).db.insert("pages", a.doc) }),
    all: queryGeneric({ args: {}, handler: (ctx) => (ctx as unknown as Ctx).db.query("pages").collect() }),
  },
  vault: {
    insert: mutationGeneric({ args: { id: v.string(), _e2ee: any }, handler: (ctx, a) => (ctx as unknown as Ctx).db.insert("vault", { _e2ee: a._e2ee }, { id: a.id }) }),
  },
};

/** (An app that keeps its files: what the migrations replace goes all the same.) */
export const app = defineApp({ storage: { unreferenced: "keep", fileIds: "unique" } }).use(e2eeComponent).use(workpool, { name: "pool" });

/** `reads`: a document that the app's trigger of `notes` asks for at each update. */
export const trigger: { reads?: string | undefined } = {};
const triggers = defineTriggers({ notes: (ctx: any, change: any) => void (trigger.reads !== undefined && change.oldDoc && ctx.db.get(trigger.reads)) } as never);

export default createEmberWorker({ schema, functions, app, triggers });
