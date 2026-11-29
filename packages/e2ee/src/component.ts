/**
 * `e2eeComponent` (docs/design/e2ee.md §5): the server side of the key tree. It stores and serves sigchain links,
 * keyboxes and grants, checks their FORMAT and NUMBERING, and enforces Better Auth roles (defense in depth). It never
 * sees a private key, a scope secret nor a DEK in clear, and it authenticates nothing on the client's behalf: clients
 * verify every link and grant themselves (`sigchain.ts`, `keys.ts`, `grants.ts`).
 *
 * Topology (§5.4):
 * - the org's shard (`org:<orgId>`, where Better Auth's organization rows are replicated): `org_sigchain`, `scopes`,
 *   `scope_keyboxes`, `e2ee_grants`, `pending_revocations`, and the skeletons `migration_jobs` (PR 7) and
 *   `kt_org_log` (PR 9);
 * - the user directory, by `directoryMode` (install config, read by the `E2ee` helper):
 *   - `"replicated"` (default): `users`, `user_sigchain`, `user_devices` are `.replicated()`: written in
 *     `global:main` (`directory.*`), copied to every shard and read there locally (0 RTT: `email` inbound, inter-org);
 *   - `"sharded"`: `dir_users`, `dir_user_sigchain`, `dir_user_devices` in the user's own shard `e2ee_dir:<userId>`
 *     (`shardedDirectory.*`, `shard: { e2ee_dir: "userId" }`), reached by the client directly or by an action's
 *     `ctx.onShard` (no copy of millions of users in every shard);
 *   - `user_vaults` (skeleton, PR 4) lives in the directory's shard in both modes.
 *
 * Cost in rows (PLAN §19): an encrypted document carries its DEK in `_e2ee.wk`: 0 rows here. A grant is 1 row (its
 * `grantsVersion` is the max over the item's rows, so no counter row). A link is 1 row (+ 1 `scopes` row for an
 * epoch). A keybox is 1 row per recipient and epoch.
 */
import { componentBuilders, defineComponent, defineErrors, defineSchema, defineTable, v, type FunctionReference } from "@freecorps/ember-server";
import { betterAuthOrgId, betterAuthRole, DEFAULT_ADMIN_ROLES, rolesOf } from "./auth.ts";
import { constantTimeEqual, type Bytes } from "./crypto/bytes.ts";
import { parseGrant, grantTargetKey, type SignedGrant } from "./grants.ts";
import { parseSigchainLink, signingKeyId, type OrgEvent, type ParsedLink, type SignedLink, type UserEvent } from "./sigchain.ts";

// ------------------------------------------------------------------------------------------------ schema

const linkFields = { chainGen: v.number(), seq: v.number(), hash: v.bytes(), type: v.string(), body: v.bytes(), sigs: v.array(v.bytes()), at: v.number(), by: v.string() };
const userFields = {
  userId: v.string(),
  chainGen: v.number(),
  seq: v.number(),
  head: v.bytes(),
  masterSuite: v.string(),
  masterKeyId: v.bytes(),
  userKem: v.string(),
  userKey: v.bytes(),
  userKeyVersion: v.number(),
  updatedAt: v.number(),
};
const deviceFields = {
  userId: v.string(),
  deviceId: v.string(),
  suite: v.string(),
  keyId: v.bytes(),
  encKem: v.optional(v.string()),
  encKey: v.optional(v.bytes()),
  name: v.optional(v.string()),
  revoked: v.boolean(),
  chainGen: v.number(),
  seq: v.number(),
};

const schema = defineSchema({
  tables: {
    // ---- the org's shard
    /** One row per link of the org's sigchain. */
    org_sigchain: defineTable({ orgId: v.string(), ...linkFields }).index("by_pos", ["orgId", "chainGen", "seq"]),
    /** The server's (untrusted) view of each scope's current epoch and public key, from the chain (zero-access sealing). */
    scopes: defineTable({ orgId: v.string(), scope: v.string(), epoch: v.number(), kem: v.string(), publicKey: v.bytes(), corporate: v.boolean(), seq: v.number() }).index("by_scope", ["orgId", "scope", "epoch"]),
    /** A scope secret wrapped for one recipient (`user:<id>`, `org:<epoch>`, `scope:<scope>:<epoch>`, `recovery`). */
    scope_keyboxes: defineTable({ orgId: v.string(), scope: v.string(), epoch: v.number(), recipient: v.string(), wrapped: v.bytes(), by: v.string(), at: v.number() })
      .index("by_recipient", ["orgId", "recipient", "scope", "epoch"])
      .index("by_scope", ["orgId", "scope", "epoch"]),
    /** One row per grant (an item shared outside its scope). */
    e2ee_grants: defineTable({
      orgId: v.string(),
      gid: v.string(),
      itemShard: v.string(),
      itemTable: v.string(),
      itemId: v.string(),
      kc: v.bytes(),
      target: v.string(),
      grantor: v.string(),
      body: v.bytes(),
      sig: v.bytes(),
      /** The item's grants version after this row's last write (the item's version is the max over its rows). */
      grantsVersion: v.number(),
      createdAt: v.number(),
      expiresAt: v.optional(v.number()),
      maxAccesses: v.optional(v.number()),
      accesses: v.number(),
      revokedAt: v.optional(v.number()),
    })
      .index("by_gid", ["gid"])
      .index("by_item", ["orgId", "itemShard", "itemTable", "itemId", "grantsVersion"])
      .index("by_target", ["orgId", "target"]),
    /** Members Better Auth removed (or demoted) whose `remove_member` / epoch rotation an admin still has to sign. */
    pending_revocations: defineTable({ orgId: v.string(), userId: v.string(), reason: v.string(), at: v.number(), resolvedSeq: v.optional(v.number()) }).index("by_user", ["orgId", "userId"]),
    /** Skeleton for PR 7 (`ember e2ee migrate`). */
    migration_jobs: defineTable({ orgId: v.string(), kind: v.string(), table: v.string(), state: v.string(), createdAt: v.number(), updatedAt: v.number() }).index("by_state", ["orgId", "state"]),
    /** Skeleton for PR 9 (Key Transparency: the org's map leaves). */
    kt_org_log: defineTable({ orgId: v.string(), chainGen: v.number(), seq: v.number(), hash: v.bytes(), at: v.number() }).index("by_pos", ["orgId", "chainGen", "seq"]),

    // ---- the user directory, `directoryMode: "replicated"` (written in global:main, read everywhere)
    users: defineTable(userFields).index("by_user", ["userId"]).replicated(),
    user_sigchain: defineTable({ userId: v.string(), ...linkFields }).index("by_pos", ["userId", "chainGen", "seq"]).replicated(),
    user_devices: defineTable(deviceFields).index("by_user", ["userId", "deviceId"]).replicated(),
    // ---- `directoryMode: "sharded"` (in `e2ee_dir:<userId>`)
    dir_users: defineTable(userFields).index("by_user", ["userId"]),
    dir_user_sigchain: defineTable({ userId: v.string(), ...linkFields }).index("by_pos", ["userId", "chainGen", "seq"]),
    dir_user_devices: defineTable(deviceFields).index("by_user", ["userId", "deviceId"]),
    /** Skeleton for PR 4 (vault slots: passkey PRF, recovery key, passphrase). */
    user_vaults: defineTable({ userId: v.string(), slot: v.string(), kind: v.string(), data: v.bytes(), updatedAt: v.number() }).index("by_user", ["userId", "slot"]),
  },
});

export const vDirectoryMode = v.union(v.literal("replicated"), v.literal("sharded"));
const configValidator = v.optional(
  v.object({
    /** Where the user directory lives (default `replicated`). */
    directoryMode: v.optional(vDirectoryMode),
    /** Better Auth roles allowed to append administrative org links and publish keyboxes (default owner, admin). */
    adminRoles: v.optional(v.array(v.string())),
  }),
);
export type E2eeConfig = { directoryMode?: "replicated" | "sharded"; adminRoles?: string[] } | undefined;

/** The shard kind of `directoryMode: "sharded"`: `e2ee_dir:<userId>`. */
export const DIRECTORY_SHARD_KIND = "e2ee_dir";
export const directoryShard = (userId: string): string => `${DIRECTORY_SHARD_KIND}:${userId}`;

/** Bounds (DoS): links per generation served, keyboxes per publish, wrapped sizes. */
export const E2EE_COMPONENT_LIMITS = Object.freeze({ links: 4096, keyboxesPerPublish: 500, wrapped: 2048, grantsPerItem: 1000, grantBody: 8192 });

// ------------------------------------------------------------------------------------------------ errors

/** The component's errors (server-side, fixed messages; data carries labels and ids the server already holds). */
export const e2eeComponentErrors = defineErrors({
  /** A compare-and-set lost: another link took that position, the item's `kc` changed, the `gid` exists. Re-read and retry. */
  E2eeConflict: { data: v.object({ what: v.string() }), status: 409, message: "e2ee: conflict, re-read and retry" },
  /** The caller may not do this (not signed in as the actor, Better Auth role, pending revocation). */
  E2eeForbidden: { data: v.object({ reason: v.string() }), status: 403, message: "e2ee: forbidden" },
  /** A request the format rules refuse (a link or grant of another org / user, an unknown scope epoch, a size). */
  E2eeBadRequest: { data: v.object({ what: v.string() }), status: 400, message: "e2ee: bad request" },
  /** The grant is not served: missing, revoked, expired, or out of accesses. */
  E2eeGrantUnavailable: { data: v.object({ reason: v.string() }), status: 410, message: "e2ee: grant unavailable" },
});
const conflict = (what: string) => e2eeComponentErrors.E2eeConflict({ what });
const forbidden = (reason: string) => e2eeComponentErrors.E2eeForbidden({ reason });
const badRequest = (what: string) => e2eeComponentErrors.E2eeBadRequest({ what });
const unavailable = (reason: string) => e2eeComponentErrors.E2eeGrantUnavailable({ reason });

// ------------------------------------------------------------------------------------------- loose db

/**
 * The component's tables through one structural interface: the same code serves the replicated and the sharded
 * directory tables (different names, same shapes).
 */
type Row = Record<string, unknown> & { _id: string };
interface Range {
  eq(field: string, value: unknown): Range;
  gt(field: string, value: unknown): Range;
  gte(field: string, value: unknown): Range;
  lt(field: string, value: unknown): Range;
  lte(field: string, value: unknown): Range;
}
interface LooseQuery {
  withIndex(name: string, f?: (q: Range) => Range): LooseQuery;
  order(o: "asc" | "desc"): LooseQuery;
  first(): Row | null;
  collect(): Row[];
  take(n: number): Row[];
}
interface LooseDb {
  query(table: string): LooseQuery;
  insert(table: string, doc: Record<string, unknown>): string;
  patch(id: string, doc: Record<string, unknown>): void;
  replace(id: string, doc: Record<string, unknown>): void;
  delete(id: string): void;
}
type AnyCtx = { db: unknown; auth: { getUserIdentity(): { subject: string } | null }; now: number; component?: { config?: unknown } };
const dbOf = (ctx: AnyCtx): LooseDb => ctx.db as LooseDb;
const configOf = (ctx: AnyCtx): NonNullable<E2eeConfig> => (ctx.component?.config as E2eeConfig) ?? {};
const adminRolesOf = (ctx: AnyCtx): readonly string[] => configOf(ctx).adminRoles ?? DEFAULT_ADMIN_ROLES;


// ---------------------------------------------------------------------------------------------- actors

/**
 * Who calls, as the app's helper resolved it from Better Auth (`E2ee` reads the shard's `auth:member` replica): the
 * user and their role in the org. Clients never call component functions directly (contracts.md "Componentes"), so
 * this comes from app code; the component still checks it is the signed-in identity.
 */
const vActor = v.object({ userId: v.string(), role: v.string() });
type Actor = { userId: string; role: string };

function requireActor(ctx: AnyCtx, actor: Actor, orgId: string, need: "member" | "admin" | "owner"): void {
  const me = ctx.auth.getUserIdentity();
  if (!me || me.subject !== actor.userId) throw forbidden("identity");
  const roles = rolesOf(actor.role);
  if (roles.length === 0) throw forbidden("member");
  if (need === "admin" && !roles.some((r) => adminRolesOf(ctx).includes(r))) throw forbidden("role");
  if (need === "owner" && !roles.includes("owner")) throw forbidden("role");
  if (pendingRevocation(ctx, orgId, actor.userId)) throw forbidden("revoked");
}

function pendingRevocation(ctx: AnyCtx, orgId: string, userId: string): boolean {
  const r = dbOf(ctx)
    .query("pending_revocations")
    .withIndex("by_user", (q) => q.eq("orgId", orgId).eq("userId", userId))
    .first();
  return r !== null && r.reason === "removed";
}

// ------------------------------------------------------------------------------------------- sigchains

const vLink = v.object({ body: v.bytes(), sigs: v.array(v.bytes()) });
const vHead = v.nullable(v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() }));

const headOf = (db: LooseDb, table: string, key: string, id: string): Row | null =>
  db
    .query(table)
    .withIndex("by_pos", (q) => q.eq(key, id))
    .order("desc")
    .first();

/**
 * The position rule every append obeys (the server's part of anti-fork): the first link of a chain is (1, 1);
 * after `head` comes `(head.chainGen, head.seq + 1)` with `prevHash = head.hash`, or a `recovery_reset` at
 * `(head.chainGen + 1, 1)`. Anything else, a concurrent append included, is `E2eeConflict { what: "head" }`.
 */
function checkPosition(p: ParsedLink, head: Row | null): void {
  if (!head) {
    if (p.chainGen !== 1 || p.seq !== 1) throw conflict("head");
    return;
  }
  const hg = head.chainGen as number;
  const hs = head.seq as number;
  if (p.chainGen === hg && p.seq === hs + 1 && p.prevHash !== null && constantTimeEqual(p.prevHash, head.hash as Uint8Array)) return;
  if (p.chainGen === hg + 1 && p.seq === 1 && p.event.type === "recovery_reset") return;
  throw conflict("head");
}

function linksOf(db: LooseDb, table: string, key: string, id: string, chainGen?: number): { chainGen: number; links: SignedLink[] } | null {
  const head = headOf(db, table, key, id);
  if (!head) return null;
  const gen = chainGen ?? (head.chainGen as number);
  const rows = db
    .query(table)
    .withIndex("by_pos", (q) => q.eq(key, id).eq("chainGen", gen))
    .take(E2EE_COMPONENT_LIMITS.links);
  return { chainGen: gen, links: rows.map((r) => ({ body: r.body as Bytes, sigs: r.sigs as Bytes[] })) };
}

const vLinks = v.nullable(v.object({ chainGen: v.number(), links: v.array(vLink) }));

/** The server's summary of the org policy: the latest `set_policy` of the current generation (untrusted). */
function serverPolicy(db: LooseDb, orgId: string): { enabled: boolean; suite: string; adminRecovery: boolean; verificationMode: string; modules: string[] } | null {
  const l = linksOf(db, "org_sigchain", "orgId", orgId);
  if (!l) return null;
  let policy: { enabled: boolean; suite: string; adminRecovery: boolean; verificationMode: string; modules: string[] } | null = null;
  for (const link of l.links) {
    const p = parseSigchainLink(link, "org");
    const e = p.event as OrgEvent;
    if (p.seq === 1 && (e.type === "org_init" || e.type === "recovery_reset")) policy = { enabled: true, suite: e.orgRootKey.suite, adminRecovery: false, verificationMode: "tofu-alert", modules: [] };
    if (e.type === "set_policy") policy = { enabled: e.enabled, suite: e.suite, adminRecovery: e.adminRecovery, verificationMode: e.verificationMode, modules: [...e.modules] };
  }
  return policy;
}

/** Derived rows of an org link (the server's cache; clients never trust them). */
function applyOrgLink(ctx: AnyCtx, orgId: string, p: ParsedLink): void {
  const db = dbOf(ctx);
  const e = p.event as OrgEvent;
  const upsertScope = (scope: string, epoch: number, kem: string, publicKey: Uint8Array, corporate: boolean) => {
    db.insert("scopes", { orgId, scope, epoch, kem, publicKey: new Uint8Array(publicKey), corporate, seq: p.seq });
  };
  switch (e.type) {
    case "rotate_org_epoch":
      upsertScope(`org:${orgId}`, e.epoch, e.publicKey.kem, e.publicKey.publicKey, true);
      break;
    case "create_scope":
      upsertScope(e.scope, e.epoch, e.publicKey.kem, e.publicKey.publicKey, e.corporate);
      break;
    case "rotate_scope_epoch": {
      const prev = db
        .query("scopes")
        .withIndex("by_scope", (q) => q.eq("orgId", orgId).eq("scope", e.scope))
        .order("desc")
        .first();
      upsertScope(e.scope, e.epoch, e.publicKey.kem, e.publicKey.publicKey, (prev?.corporate as boolean | undefined) ?? false);
      break;
    }
    case "remove_member": {
      const r = db
        .query("pending_revocations")
        .withIndex("by_user", (q) => q.eq("orgId", orgId).eq("userId", e.userId))
        .first();
      if (r && r.resolvedSeq === undefined) db.patch(r._id, { resolvedSeq: p.seq });
      break;
    }
    default:
      break;
  }
}

type DirTables = { users: string; chain: string; devices: string };
const REPLICATED_DIR: DirTables = { users: "users", chain: "user_sigchain", devices: "user_devices" };
const SHARDED_DIR: DirTables = { users: "dir_users", chain: "dir_user_sigchain", devices: "dir_user_devices" };

/** Appends a user link (only the user themself), then updates the directory's (untrusted) summary rows. */
function appendUserLink(ctx: AnyCtx, t: DirTables, userId: string, link: SignedLink): { chainGen: number; seq: number; hash: Bytes } {
  const me = ctx.auth.getUserIdentity();
  if (!me || me.subject !== userId) throw forbidden("identity");
  const p = parseSigchainLink(link, "user");
  if (p.entity !== userId) throw badRequest("entity");
  const db = dbOf(ctx);
  checkPosition(p, headOf(db, t.chain, "userId", userId));
  db.insert(t.chain, { userId, chainGen: p.chainGen, seq: p.seq, hash: p.hash, type: p.event.type, body: p.body, sigs: p.sigs, at: ctx.now, by: userId });
  const e = p.event as UserEvent;
  const summary = db
    .query(t.users)
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .first();
  const base = { userId, chainGen: p.chainGen, seq: p.seq, head: p.hash, updatedAt: ctx.now };
  if (e.type === "init" || e.type === "recovery_reset") {
    const doc = { ...base, masterSuite: e.masterKey.suite, masterKeyId: signingKeyId(e.masterKey), userKem: e.userKey.kem, userKey: new Uint8Array(e.userKey.publicKey), userKeyVersion: 1 };
    if (summary) db.replace(summary._id, doc);
    else db.insert(t.users, doc);
    // A new generation starts with no device.
    if (e.type === "recovery_reset") for (const d of db.query(t.devices).withIndex("by_user", (q) => q.eq("userId", userId)).collect()) db.delete(d._id);
  } else if (summary) {
    const patch: Record<string, unknown> = { ...base };
    if (e.type === "rotate_user_key") Object.assign(patch, { userKem: e.userKey.kem, userKey: new Uint8Array(e.userKey.publicKey), userKeyVersion: e.keyVersion });
    if (e.type === "upgrade_pq") Object.assign(patch, { masterSuite: e.masterKey.suite, masterKeyId: signingKeyId(e.masterKey), userKem: e.userKey.kem, userKey: new Uint8Array(e.userKey.publicKey), userKeyVersion: e.keyVersion });
    db.patch(summary._id, patch);
    if (e.type === "add_device") {
      db.insert(t.devices, {
        userId,
        deviceId: e.deviceId,
        suite: e.signingKey.suite,
        keyId: signingKeyId(e.signingKey),
        ...(e.encKey ? { encKem: e.encKey.kem, encKey: new Uint8Array(e.encKey.publicKey) } : {}),
        ...(e.name !== undefined ? { name: e.name } : {}),
        revoked: false,
        chainGen: p.chainGen,
        seq: p.seq,
      });
    }
    if (e.type === "revoke_device") {
      const d = db
        .query(t.devices)
        .withIndex("by_user", (q) => q.eq("userId", userId).eq("deviceId", e.deviceId))
        .first();
      if (d) db.patch(d._id, { revoked: true, seq: p.seq });
    }
  }
  return { chainGen: p.chainGen, seq: p.seq, hash: p.hash };
}

const vUser = v.nullable(
  v.object({
    userId: v.string(),
    chainGen: v.number(),
    seq: v.number(),
    head: v.bytes(),
    masterSuite: v.string(),
    masterKeyId: v.bytes(),
    userKem: v.string(),
    userKey: v.bytes(),
    userKeyVersion: v.number(),
    updatedAt: v.number(),
  }),
);
const vDevice = v.object({
  deviceId: v.string(),
  suite: v.string(),
  keyId: v.bytes(),
  encKem: v.optional(v.string()),
  encKey: v.optional(v.bytes()),
  name: v.optional(v.string()),
  revoked: v.boolean(),
});

const stripSystem = (r: Row | null): Record<string, unknown> | null => {
  if (!r) return null;
  const { _id, _creationTime, ...rest } = r as Row & { _creationTime?: unknown };
  void _id;
  void _creationTime;
  return rest;
};

const { query, mutation } = componentBuilders<typeof schema, E2eeConfig>();

const SHARDED_SPEC = { e2ee_dir: "userId" } as const;

function directoryModule(t: DirTables, shard: typeof SHARDED_SPEC | undefined) {
  const opts = shard ? { shard } : {};
  return {
    /**
     * Appends a link to the caller's own user sigchain (format and position checked; the signatures are the
     * client's to verify). `replicated`: runs in `global:main`; `sharded`: in `e2ee_dir:<userId>`.
     */
    append: mutation({
      ...opts,
      args: { userId: v.string(), link: vLink },
      returns: v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() }),
      handler: (ctx, a) => appendUserLink(ctx as unknown as AnyCtx, t, a.userId, a.link),
    }),
    /** Every link of the user's latest (or given) generation. */
    links: query({
      ...opts,
      args: { userId: v.string(), chainGen: v.optional(v.number()) },
      returns: vLinks,
      handler: (ctx, a) => linksOf(dbOf(ctx as unknown as AnyCtx), t.chain, "userId", a.userId, a.chainGen),
    }),
    /** The directory's summary of a user (head, current public keys): a cache to route by, never trusted by clients. */
    user: query({
      ...opts,
      args: { userId: v.string() },
      returns: vUser,
      handler: (ctx, a) =>
        stripSystem(
          dbOf(ctx as unknown as AnyCtx)
            .query(t.users)
            .withIndex("by_user", (q) => q.eq("userId", a.userId))
            .first(),
        ) as never,
    }),
    /** The user's devices as the server derived them from the chain (for routing, e.g. push; verify the chain). */
    devices: query({
      ...opts,
      args: { userId: v.string() },
      returns: v.array(vDevice),
      handler: (ctx, a) =>
        dbOf(ctx as unknown as AnyCtx)
          .query(t.devices)
          .withIndex("by_user", (q) => q.eq("userId", a.userId))
          .collect()
          .map((d) => {
            const { userId, chainGen, seq, ...rest } = stripSystem(d)!;
            void userId;
            void chainGen;
            void seq;
            return rest;
          }) as never,
    }),
  };
}

// ---------------------------------------------------------------------------------------------- grants

const vItem = v.object({ shard: v.string(), table: v.string(), docId: v.string() });
const vGrantRow = v.object({
  gid: v.string(),
  target: v.string(),
  grantor: v.string(),
  body: v.bytes(),
  sig: v.bytes(),
  grantsVersion: v.number(),
  createdAt: v.number(),
  expiresAt: v.optional(v.number()),
  maxAccesses: v.optional(v.number()),
  accesses: v.number(),
});

/** The item's grants version: the max over its rows (0 without grants). One indexed read. */
function grantsVersionOf(db: LooseDb, orgId: string, item: { shard: string; table: string; docId: string }): number {
  const top = db
    .query("e2ee_grants")
    .withIndex("by_item", (q) => q.eq("orgId", orgId).eq("itemShard", item.shard).eq("itemTable", item.table).eq("itemId", item.docId))
    .order("desc")
    .first();
  return (top?.grantsVersion as number | undefined) ?? 0;
}

/** Whether the server still serves a grant row: not revoked, not expired, not out of accesses. */
function servable(r: Row, now: number): string | null {
  if (r.revokedAt !== undefined) return "revoked";
  if (r.expiresAt !== undefined && now >= (r.expiresAt as number)) return "expired";
  if (r.maxAccesses !== undefined && (r.accesses as number) >= (r.maxAccesses as number)) return "exhausted";
  return null;
}

const publicGrant = (r: Row): Record<string, unknown> => {
  const out: Record<string, unknown> = { gid: r.gid, target: r.target, grantor: r.grantor, body: r.body, sig: r.sig, grantsVersion: r.grantsVersion, createdAt: r.createdAt, accesses: r.accesses };
  if (r.expiresAt !== undefined) out.expiresAt = r.expiresAt;
  if (r.maxAccesses !== undefined) out.maxAccesses = r.maxAccesses;
  return out;
};

// ------------------------------------------------------------------------------------------- functions

export const functions = {
  org: {
    /** The head of the org's chain (null before `org_init`). */
    head: query({
      args: { orgId: v.string() },
      returns: vHead,
      handler: (ctx, a) => {
        const h = headOf(dbOf(ctx as unknown as AnyCtx), "org_sigchain", "orgId", a.orgId);
        return h ? { chainGen: h.chainGen as number, seq: h.seq as number, hash: h.hash as Bytes } : null;
      },
    }),
    /** Every link of the org's latest (or given) generation: what a client verifies (`verifyOrgSigchain`). */
    links: query({
      args: { orgId: v.string(), chainGen: v.optional(v.number()) },
      returns: vLinks,
      handler: (ctx, a) => linksOf(dbOf(ctx as unknown as AnyCtx), "org_sigchain", "orgId", a.orgId, a.chainGen),
    }),
    /**
     * Appends a link to the org's chain. Defense in depth: the actor must have an admin role in Better Auth
     * (`org_init` and `recovery_reset`: `owner`), the link must be well-formed, of this org, and at the next position
     * (CAS: `E2eeConflict { what: "head" }` when another append got there first). Clients still verify signatures.
     */
    append: mutation({
      args: { orgId: v.string(), link: vLink, actor: vActor },
      returns: v.object({ chainGen: v.number(), seq: v.number(), hash: v.bytes() }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const p = parseSigchainLink(a.link, "org");
        const genesis = p.seq === 1;
        requireActor(c, a.actor, a.orgId, genesis ? "owner" : "admin");
        if (p.entity !== a.orgId) throw badRequest("entity");
        const e = p.event as OrgEvent;
        if ((e.type === "org_init" || e.type === "recovery_reset") && (e.orgId !== a.orgId || e.creatorUserId !== a.actor.userId)) throw badRequest("creator");
        const db = dbOf(c);
        checkPosition(p, headOf(db, "org_sigchain", "orgId", a.orgId));
        db.insert("org_sigchain", { orgId: a.orgId, chainGen: p.chainGen, seq: p.seq, hash: p.hash, type: e.type, body: p.body, sigs: p.sigs, at: c.now, by: a.actor.userId });
        applyOrgLink(c, a.orgId, p);
        return { chainGen: p.chainGen, seq: p.seq, hash: p.hash };
      },
    }),
    /**
     * The server's own (UNTRUSTED) reading of the org: the head, the latest signed policy and every scope's current
     * epoch and public key. For server-side flows that trust the server anyway (zero-access sealing of inbound mail,
     * §9.1); a client never takes the policy or a key from here.
     */
    state: query({
      args: { orgId: v.string() },
      returns: v.object({
        head: vHead,
        policy: v.nullable(v.object({ enabled: v.boolean(), suite: v.string(), adminRecovery: v.boolean(), verificationMode: v.string(), modules: v.array(v.string()) })),
        scopes: v.array(v.object({ scope: v.string(), epoch: v.number(), kem: v.string(), publicKey: v.bytes(), corporate: v.boolean() })),
        pendingRevocations: v.number(),
      }),
      handler: (ctx, a) => {
        const db = dbOf(ctx as unknown as AnyCtx);
        const h = headOf(db, "org_sigchain", "orgId", a.orgId);
        const latest = new Map<string, Row>();
        for (const r of db.query("scopes").withIndex("by_scope", (q) => q.eq("orgId", a.orgId)).collect()) latest.set(r.scope as string, r);
        const pending = db
          .query("pending_revocations")
          .withIndex("by_user", (q) => q.eq("orgId", a.orgId))
          .collect()
          .filter((r) => r.resolvedSeq === undefined).length;
        return {
          head: h ? { chainGen: h.chainGen as number, seq: h.seq as number, hash: h.hash as Bytes } : null,
          policy: serverPolicy(db, a.orgId),
          scopes: [...latest.values()].map((r) => ({ scope: r.scope as string, epoch: r.epoch as number, kem: r.kem as string, publicKey: r.publicKey as Bytes, corporate: r.corporate as boolean })),
          pendingRevocations: pending,
        };
      },
    }),
    /** A scope's public key (current or given epoch), as the server read it from the chain: zero-access sealing (§9.1). */
    scopePublicKey: query({
      args: { orgId: v.string(), scope: v.string(), epoch: v.optional(v.number()) },
      returns: v.nullable(v.object({ scope: v.string(), epoch: v.number(), kem: v.string(), publicKey: v.bytes() })),
      handler: (ctx, a) => {
        const rows = dbOf(ctx as unknown as AnyCtx)
          .query("scopes")
          .withIndex("by_scope", (q) => (a.epoch === undefined ? q.eq("orgId", a.orgId).eq("scope", a.scope) : q.eq("orgId", a.orgId).eq("scope", a.scope).eq("epoch", a.epoch)))
          .order("desc")
          .first();
        return rows ? { scope: rows.scope as string, epoch: rows.epoch as number, kem: rows.kem as string, publicKey: rows.publicKey as Bytes } : null;
      },
    }),
  },

  keyboxes: {
    /**
     * Publishes keyboxes (admins). Each `(scope, epoch)` must have been announced in the chain (a `scopes` row); a
     * keybox for the same `(recipient, scope, epoch)` is replaced. The wrapped bytes are opaque here.
     */
    publish: mutation({
      args: { orgId: v.string(), actor: vActor, boxes: v.array(v.object({ scope: v.string(), epoch: v.number(), recipient: v.string(), wrapped: v.bytes() })) },
      returns: v.number(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "admin");
        if (a.boxes.length > E2EE_COMPONENT_LIMITS.keyboxesPerPublish) throw badRequest("boxes");
        const db = dbOf(c);
        for (const b of a.boxes) {
          if (b.wrapped.length === 0 || b.wrapped.length > E2EE_COMPONENT_LIMITS.wrapped) throw badRequest("wrapped");
          if (!/^(user:.+|org:\d+|scope:.+:\d+|recovery)$/.test(b.recipient)) throw badRequest("recipient");
          const known = db
            .query("scopes")
            .withIndex("by_scope", (q) => q.eq("orgId", a.orgId).eq("scope", b.scope).eq("epoch", b.epoch))
            .first();
          if (!known) throw badRequest("epoch");
          const cur = db
            .query("scope_keyboxes")
            .withIndex("by_recipient", (q) => q.eq("orgId", a.orgId).eq("recipient", b.recipient).eq("scope", b.scope).eq("epoch", b.epoch))
            .first();
          const doc = { orgId: a.orgId, scope: b.scope, epoch: b.epoch, recipient: b.recipient, wrapped: b.wrapped, by: a.actor.userId, at: c.now };
          if (cur) db.replace(cur._id, doc);
          else db.insert("scope_keyboxes", doc);
        }
        return a.boxes.length;
      },
    }),
    /**
     * Keyboxes for `recipients`. `user:<id>`: only that user; `recovery`: only admins; `org:` / `scope:` boxes
     * (wrapped under another Scope Key): any member. A member Better Auth removed is no longer served (pending
     * revocation), before any admin signs `remove_member`.
     */
    forRecipients: query({
      args: { orgId: v.string(), actor: vActor, recipients: v.array(v.string()), scope: v.optional(v.string()) },
      returns: v.array(v.object({ scope: v.string(), epoch: v.number(), recipient: v.string(), wrapped: v.bytes() })),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "member");
        const admin = rolesOf(a.actor.role).some((r) => adminRolesOf(c).includes(r));
        if (a.recipients.length > 64) throw badRequest("recipients");
        const out: { scope: string; epoch: number; recipient: string; wrapped: Bytes }[] = [];
        for (const recipient of a.recipients) {
          if (recipient.startsWith("user:") && recipient !== `user:${a.actor.userId}`) throw forbidden("recipient");
          if (recipient === "recovery" && !admin) throw forbidden("role");
          const rows = dbOf(c)
            .query("scope_keyboxes")
            .withIndex("by_recipient", (q) => (a.scope === undefined ? q.eq("orgId", a.orgId).eq("recipient", recipient) : q.eq("orgId", a.orgId).eq("recipient", recipient).eq("scope", a.scope)))
            .take(E2EE_COMPONENT_LIMITS.links);
          for (const r of rows) out.push({ scope: r.scope as string, epoch: r.epoch as number, recipient, wrapped: r.wrapped as Bytes });
        }
        return out;
      },
    }),
  },

  grants: {
    /**
     * Stores a grant (1 row). CAS on the item's `kc`: the app's helper reads the item's current `_e2ee.kc` in the
     * same transaction and passes it as `currentKc`; a grant made for another envelope version is
     * `E2eeConflict { what: "kc" }` (the client re-reads, unwraps the current DEK and wraps again). The grantor must
     * be the actor; the format is checked (the signature is the recipient's to verify). Bumps the item's
     * `grantsVersion`, which a `rekey` (PR 7) compares.
     */
    create: mutation({
      args: { orgId: v.string(), actor: vActor, grant: v.object({ body: v.bytes(), sig: v.bytes() }), currentKc: v.bytes() },
      returns: v.object({ gid: v.string(), grantsVersion: v.number() }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "member");
        if (a.grant.body.length > E2EE_COMPONENT_LIMITS.grantBody) throw badRequest("grant");
        const g = parseGrant(a.grant as SignedGrant);
        if (g.org !== a.orgId) throw badRequest("org");
        if (g.grantor.userId !== a.actor.userId) throw forbidden("grantor");
        if (a.currentKc.length !== g.kc.length || !constantTimeEqual(a.currentKc, g.kc)) throw conflict("kc");
        const db = dbOf(c);
        if (db.query("e2ee_grants").withIndex("by_gid", (q) => q.eq("gid", g.gid)).first()) throw conflict("gid");
        const grantsVersion = grantsVersionOf(db, a.orgId, g.item) + 1;
        db.insert("e2ee_grants", {
          orgId: a.orgId,
          gid: g.gid,
          itemShard: g.item.shard,
          itemTable: g.item.table,
          itemId: g.item.docId,
          kc: g.kc,
          target: grantTargetKey(g.target),
          grantor: g.grantor.userId,
          body: new Uint8Array(a.grant.body),
          sig: new Uint8Array(a.grant.sig),
          grantsVersion,
          createdAt: c.now,
          ...(g.expiresAt !== undefined ? { expiresAt: g.expiresAt } : {}),
          ...(g.maxAccesses !== undefined ? { maxAccesses: g.maxAccesses } : {}),
          accesses: 0,
        });
        return { gid: g.gid, grantsVersion };
      },
    }),
    /** The item's served grants (not revoked, not expired, with accesses left) and its `grantsVersion`. */
    forItem: query({
      args: { orgId: v.string(), item: vItem, target: v.optional(v.string()) },
      returns: v.object({ grantsVersion: v.number(), grants: v.array(vGrantRow) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const rows = dbOf(c)
          .query("e2ee_grants")
          .withIndex("by_item", (q) => q.eq("orgId", a.orgId).eq("itemShard", a.item.shard).eq("itemTable", a.item.table).eq("itemId", a.item.docId))
          .take(E2EE_COMPONENT_LIMITS.grantsPerItem);
        const grantsVersion = rows.reduce((m, r) => Math.max(m, r.grantsVersion as number), 0);
        const grants = rows.filter((r) => servable(r, c.now) === null && (a.target === undefined || r.target === a.target)).map(publicGrant);
        return { grantsVersion, grants: grants as never };
      },
    }),
    /** Served grants to a target (`user:<me>`: only that user; `scope:` / `org:` targets: members). */
    forTarget: query({
      args: { orgId: v.string(), actor: vActor, target: v.string() },
      returns: v.array(vGrantRow),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        requireActor(c, a.actor, a.orgId, "member");
        if (a.target.startsWith("user:") && a.target !== `user:${a.actor.userId}`) throw forbidden("target");
        if (a.target.startsWith("link:")) throw forbidden("target");
        return dbOf(c)
          .query("e2ee_grants")
          .withIndex("by_target", (q) => q.eq("orgId", a.orgId).eq("target", a.target))
          .take(E2EE_COMPONENT_LIMITS.grantsPerItem)
          .filter((r) => servable(r, c.now) === null)
          .map(publicGrant) as never;
      },
    }),
    /** The item's current `grantsVersion` (0 without grants). */
    version: query({
      args: { orgId: v.string(), item: vItem },
      returns: v.number(),
      handler: (ctx, a) => grantsVersionOf(dbOf(ctx as unknown as AnyCtx), a.orgId, a.item),
    }),
    /**
     * Revokes a grant (its grantor or an admin): `revokedAt` set, the server stops serving it at once, and the item's
     * `grantsVersion` goes up. The row stays (a tombstone keeps the version monotonic). Retroactive revocation
     * against someone who kept the DEK is a `rekey` of the item (PR 7).
     */
    revoke: mutation({
      args: { orgId: v.string(), actor: vActor, gid: v.string() },
      returns: v.number(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        const r = db.query("e2ee_grants").withIndex("by_gid", (q) => q.eq("gid", a.gid)).first();
        if (!r || r.orgId !== a.orgId) throw unavailable("missing");
        requireActor(c, a.actor, a.orgId, r.grantor === a.actor.userId ? "member" : "admin");
        const item = { shard: r.itemShard as string, table: r.itemTable as string, docId: r.itemId as string };
        const grantsVersion = grantsVersionOf(db, a.orgId, item) + 1;
        if (r.revokedAt === undefined) db.patch(r._id, { revokedAt: c.now, grantsVersion });
        else return r.grantsVersion as number;
        return grantsVersion;
      },
    }),
    /**
     * A link's grant, for whoever holds the URL (anonymous). Refused when revoked, expired or out of accesses; with
     * `maxAccesses`, each call counts one access (one row write). The key is in the URL fragment: never here.
     */
    openLink: mutation({
      args: { orgId: v.string(), gid: v.string() },
      returns: v.object({ body: v.bytes(), sig: v.bytes(), item: vItem, accesses: v.number(), maxAccesses: v.optional(v.number()), expiresAt: v.optional(v.number()) }),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        const r = db.query("e2ee_grants").withIndex("by_gid", (q) => q.eq("gid", a.gid)).first();
        if (!r || r.orgId !== a.orgId || r.target !== `link:${a.gid}`) throw unavailable("missing");
        const why = servable(r, c.now);
        if (why) throw unavailable(why);
        const accesses = (r.accesses as number) + (r.maxAccesses !== undefined ? 1 : 0);
        if (r.maxAccesses !== undefined) db.patch(r._id, { accesses });
        return {
          body: r.body as Bytes,
          sig: r.sig as Bytes,
          item: { shard: r.itemShard as string, table: r.itemTable as string, docId: r.itemId as string },
          accesses,
          ...(r.maxAccesses !== undefined ? { maxAccesses: r.maxAccesses as number } : {}),
          ...(r.expiresAt !== undefined ? { expiresAt: r.expiresAt as number } : {}),
        };
      },
    }),
  },

  revocations: {
    /**
     * Better Auth removed `userId` from the org (`e2eeAuthTriggers` on the `auth:member` replica): from now on the
     * server serves them no keybox and no grant of the org, and admins see a pending revocation to sign
     * (`remove_member`, then `rotate_*_epoch` with keyboxes only for active members: forward revocation). `demoted`
     * (an admin lost the role) only lists the pending `remove_admin`.
     */
    memberChanged: mutation({
      args: { orgId: v.string(), userId: v.string(), change: v.union(v.literal("removed"), v.literal("demoted"), v.literal("added")) },
      returns: v.null(),
      handler: (ctx, a) => {
        const c = ctx as unknown as AnyCtx;
        const db = dbOf(c);
        const cur = db
          .query("pending_revocations")
          .withIndex("by_user", (q) => q.eq("orgId", a.orgId).eq("userId", a.userId))
          .first();
        if (a.change === "added") {
          if (cur && cur.reason === "removed") db.delete(cur._id);
          return null;
        }
        if (cur && cur.reason === "removed" && a.change === "demoted") return null;
        const doc = { orgId: a.orgId, userId: a.userId, reason: a.change, at: c.now };
        if (cur) db.replace(cur._id, doc);
        else db.insert("pending_revocations", doc);
        return null;
      },
    }),
    /** Revocations admins still have to sign (not yet resolved by a `remove_member` link). */
    pending: query({
      args: { orgId: v.string() },
      returns: v.array(v.object({ userId: v.string(), reason: v.string(), at: v.number() })),
      handler: (ctx, a) =>
        dbOf(ctx as unknown as AnyCtx)
          .query("pending_revocations")
          .withIndex("by_user", (q) => q.eq("orgId", a.orgId))
          .collect()
          .filter((r) => r.resolvedSeq === undefined)
          .map((r) => ({ userId: r.userId as string, reason: r.reason as string, at: r.at as number })),
    }),
  },

  /** `directoryMode: "replicated"`: runs in `global:main` (writes elsewhere fail with `ReadOnlyTable`). */
  directory: directoryModule(REPLICATED_DIR, undefined),
  /** `directoryMode: "sharded"`: runs in the user's shard `e2ee_dir:<userId>`. */
  shardedDirectory: directoryModule(SHARDED_DIR, SHARDED_SPEC),
};

export const e2eeComponent = defineComponent({
  name: "e2ee",
  schema,
  config: configValidator,
  functions,
});

// ------------------------------------------------------------------------------------------------ helper

type Ref<T extends "query" | "mutation"> = FunctionReference<T, "public">;
type DirectoryApi = { append: Ref<"mutation">; links: Ref<"query">; user: Ref<"query">; devices: Ref<"query"> };

/** What `components.<name>` of the e2ee component looks like (structural: any install name works). */
export interface E2eeComponentApi {
  org: { head: Ref<"query">; links: Ref<"query">; append: Ref<"mutation">; state: Ref<"query">; scopePublicKey: Ref<"query"> };
  keyboxes: { publish: Ref<"mutation">; forRecipients: Ref<"query"> };
  grants: { create: Ref<"mutation">; forItem: Ref<"query">; forTarget: Ref<"query">; version: Ref<"query">; revoke: Ref<"mutation">; openLink: Ref<"mutation"> };
  revocations: { memberChanged: Ref<"mutation">; pending: Ref<"query"> };
  directory: DirectoryApi;
  shardedDirectory: DirectoryApi;
}

export type E2eeOptions = {
  /** Must match the install's `directoryMode` (default `replicated`). */
  directoryMode?: "replicated" | "sharded";
  /** Better Auth roles allowed to administer (default owner, admin). Keep in sync with the install config. */
  adminRoles?: readonly string[];
  /** The org of the current shard (default: its `auth:organization` replica row). */
  orgId?: (ctx: { db: unknown }) => string | null;
  /** A user's role in that org (default: the shard's `auth:member` replica). */
  role?: (ctx: { db: unknown }, userId: string) => string | null;
};

type HelperCtx = { db: unknown; auth: { getUserIdentity(): { subject: string } | null }; runQuery(fn: unknown, args?: unknown): unknown };
type HelperWriteCtx = HelperCtx & { runMutation(fn: unknown, args?: unknown): unknown };
type AppDb = { get(id: string): Record<string, unknown> | null; normalizeId(table: string, id: string): string | null };

/** A link, keybox or grant as a client sends it (bytes). */
export type E2eeKeyboxInput = { scope: string; epoch: number; recipient: string; wrapped: Uint8Array };
export type E2eeGrantRow = { gid: string; target: string; grantor: string; body: Bytes; sig: Bytes; grantsVersion: number; createdAt: number; expiresAt?: number; maxAccesses?: number; accesses: number };
export type E2eeHead = { chainGen: number; seq: number; hash: Bytes };

/**
 * Typed helper over an installed `e2eeComponent`, for the app's own functions (clients never call component
 * functions directly). It resolves the org from the shard (Better Auth's replica), the caller and their role, reads
 * the item a grant is for in the same transaction (the `kc` CAS), and routes the directory by `directoryMode`.
 *
 *   const e2ee = new E2ee(components.e2ee);
 *   export const appendOrgLink = mutation({ shard: { org: fromAuth("org") }, args: { link: vLink },
 *     handler: (ctx, a) => e2ee.appendOrgLink(ctx, a.link) });
 */
export class E2ee {
  readonly admins: readonly string[];
  constructor(
    readonly component: E2eeComponentApi,
    readonly options: E2eeOptions = {},
  ) {
    this.admins = options.adminRoles ?? DEFAULT_ADMIN_ROLES;
  }

  /** The org of the shard the function runs in (`E2eeForbidden { reason: "org" }` when there is none). */
  orgId(ctx: { db: unknown }): string {
    const id = (this.options.orgId ?? betterAuthOrgId)(ctx);
    if (!id) throw forbidden("org");
    return id;
  }

  /** The signed-in caller and their Better Auth role in this org (`E2eeForbidden` when signed out or not a member). */
  actor(ctx: HelperCtx): { orgId: string; actor: Actor } {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    const orgId = this.orgId(ctx);
    const role = (this.options.role ?? betterAuthRole)(ctx, me.subject);
    if (!role) throw forbidden("member");
    return { orgId, actor: { userId: me.subject, role } };
  }

  /** Whether the caller is an admin of this org in Better Auth. */
  isAdmin(ctx: HelperCtx): boolean {
    return rolesOf(this.actor(ctx).actor.role).some((r) => this.admins.includes(r));
  }

  // ---- org sigchain

  /** Appends a link to this org's chain (admins; `org_init` / `recovery_reset`: owners). */
  appendOrgLink(ctx: HelperWriteCtx, link: SignedLink): E2eeHead {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runMutation(this.component.org.append, { orgId, link, actor }) as E2eeHead;
  }

  /** The org chain (members only): every link of the latest (or given) generation. */
  orgLinks(ctx: HelperCtx, o: { chainGen?: number } = {}): { chainGen: number; links: SignedLink[] } | null {
    const { orgId } = this.actor(ctx);
    return ctx.runQuery(this.component.org.links, { orgId, ...(o.chainGen !== undefined ? { chainGen: o.chainGen } : {}) }) as { chainGen: number; links: SignedLink[] } | null;
  }

  /** Another org's chain (inter-org grants need its keys; verified by the client like any chain). */
  orgLinksOf(ctx: HelperCtx, orgId: string): { chainGen: number; links: SignedLink[] } | null {
    return ctx.runQuery(this.component.org.links, { orgId }) as { chainGen: number; links: SignedLink[] } | null;
  }

  /** Revocations admins still have to sign (admins only). */
  pendingRevocations(ctx: HelperCtx): { userId: string; reason: string; at: number }[] {
    const { orgId } = this.actor(ctx);
    if (!this.isAdmin(ctx)) throw forbidden("role");
    return ctx.runQuery(this.component.revocations.pending, { orgId }) as { userId: string; reason: string; at: number }[];
  }

  // ---- keyboxes

  /** Publishes keyboxes (admins): `sealForMembers` / `reissueAccess` rows, or `{ scope, epoch, recipient, wrapped }`. */
  publishKeyboxes(ctx: HelperWriteCtx, boxes: readonly (E2eeKeyboxInput | { scope: string; epoch: number; recipientKey: string; wrapped: Uint8Array })[]): number {
    const { orgId, actor } = this.actor(ctx);
    const rows = boxes.map((b) => ({ scope: b.scope, epoch: b.epoch, recipient: "recipientKey" in b ? b.recipientKey : b.recipient, wrapped: b.wrapped }));
    return ctx.runMutation(this.component.keyboxes.publish, { orgId, actor, boxes: rows }) as number;
  }

  /** The caller's keyboxes (`user:<me>` by default; add `org:<epoch>` / `scope:<scope>:<epoch>` recipients). */
  myKeyboxes(ctx: HelperCtx, o: { recipients?: string[]; scope?: string } = {}): E2eeKeyboxInput[] {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runQuery(this.component.keyboxes.forRecipients, { orgId, actor, recipients: o.recipients ?? [`user:${actor.userId}`], ...(o.scope !== undefined ? { scope: o.scope } : {}) }) as E2eeKeyboxInput[];
  }

  // ---- grants

  /**
   * Stores a grant for `docId` of `table` (in this shard). Reads the document in the same transaction: its current
   * `_e2ee.kc` must be the grant's (`E2eeConflict { what: "kc" }` otherwise: re-read, re-wrap, retry).
   */
  share(ctx: HelperWriteCtx, o: { table: string; docId: string; grant: SignedGrant }): { gid: string; grantsVersion: number } {
    const { orgId, actor } = this.actor(ctx);
    const doc = this.doc(ctx, o.table, o.docId);
    const kc = (doc?._e2ee as { kc?: unknown } | undefined)?.kc;
    if (!(kc instanceof Uint8Array)) throw badRequest("item");
    const g = parseGrant(o.grant);
    if (g.item.table !== o.table || g.item.docId !== o.docId) throw badRequest("item");
    return ctx.runMutation(this.component.grants.create, { orgId, actor, grant: { body: o.grant.body, sig: o.grant.sig }, currentKc: kc }) as { gid: string; grantsVersion: number };
  }

  /**
   * The item's envelope and its served grants (optionally only those to `target`), read together in one query: what
   * `openSharedItem` fetches, so a `kc` mismatch is never an artifact of two reads. Members of the org only.
   */
  itemWithGrants(ctx: HelperCtx, o: { shard: string; table: string; docId: string; target?: string }): { envelope: unknown; grantsVersion: number; grants: E2eeGrantRow[] } | null {
    const { orgId } = this.actor(ctx);
    const doc = this.doc(ctx, o.table, o.docId);
    if (!doc || doc._e2ee === undefined) return null;
    const r = ctx.runQuery(this.component.grants.forItem, { orgId, item: { shard: o.shard, table: o.table, docId: o.docId }, ...(o.target !== undefined ? { target: o.target } : {}) }) as { grantsVersion: number; grants: E2eeGrantRow[] };
    return { envelope: doc._e2ee, grantsVersion: r.grantsVersion, grants: r.grants };
  }

  /** Grants to the caller (`user:<me>`) or to a scope / org target the caller names. */
  grantsFor(ctx: HelperCtx, target?: string): E2eeGrantRow[] {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runQuery(this.component.grants.forTarget, { orgId, actor, target: target ?? `user:${actor.userId}` }) as E2eeGrantRow[];
  }

  /** Revokes a grant (its grantor or an admin). Returns the item's new `grantsVersion`. */
  revokeGrant(ctx: HelperWriteCtx, gid: string): number {
    const { orgId, actor } = this.actor(ctx);
    return ctx.runMutation(this.component.grants.revoke, { orgId, actor, gid }) as number;
  }

  /**
   * A link's grant and the item's envelope, for anyone holding the link (no sign-in). Counts one access when the
   * link has `maxAccesses`. The link key never reaches the server (it is in the URL fragment).
   */
  openLink(ctx: Omit<HelperWriteCtx, "auth">, o: { gid: string }): { grant: SignedGrant; item: { shard: string; table: string; docId: string }; envelope: unknown } {
    const orgId = this.orgId(ctx);
    const r = ctx.runMutation(this.component.grants.openLink, { orgId, gid: o.gid }) as { body: Bytes; sig: Bytes; item: { shard: string; table: string; docId: string } };
    const doc = this.doc(ctx, r.item.table, r.item.docId);
    if (!doc || doc._e2ee === undefined) throw unavailable("missing");
    return { grant: { body: r.body, sig: r.sig }, item: r.item, envelope: doc._e2ee };
  }

  // ---- directory

  private dir(): DirectoryApi {
    return this.options.directoryMode === "sharded" ? this.component.shardedDirectory : this.component.directory;
  }

  /**
   * Appends a link to the caller's own user chain. `replicated`: call it from a mutation in `global:main`; `sharded`:
   * from one in `e2ee_dir:<userId>` (`directoryShard(userId)`).
   */
  appendUserLink(ctx: HelperWriteCtx, link: SignedLink): E2eeHead {
    const me = ctx.auth.getUserIdentity();
    if (!me) throw forbidden("identity");
    return ctx.runMutation(this.dir().append, { userId: me.subject, link }) as E2eeHead;
  }

  /** A user's chain (latest generation) from the directory: in any shard when `replicated` (local copy). */
  userLinks(ctx: Pick<HelperCtx, "runQuery">, userId: string): { chainGen: number; links: SignedLink[] } | null {
    return ctx.runQuery(this.dir().links, { userId }) as { chainGen: number; links: SignedLink[] } | null;
  }

  private doc(ctx: { db: unknown }, table: string, docId: string): Record<string, unknown> | null {
    const db = ctx.db as AppDb;
    const id = db.normalizeId(table, docId);
    return id ? db.get(id) : null;
  }
}
