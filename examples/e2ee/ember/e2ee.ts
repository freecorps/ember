// The e2ee component's app functions, written over the `E2ee` helper (it reads the org from the shard, the caller and
// their Better Auth role from the shard's `auth:*` replicas). What the server stores here is public or sealed:
// signed links, keyboxes sealed to members' public keys, grants, vault slots sealed under keys only users hold. The
// server checks format, position, roles and the verifier's own rules; only the CLIENT's verifier authenticates.
import { v } from "@freecorps/ember-server";
import { E2ee, type E2eeComponentApi } from "@freecorps/ember-e2ee/component";
import { components, mutation, query } from "./_generated/server";
import { errors } from "./errors";

/** The helper over the installed component (shared by the app's functions and its triggers). */
export const e2ee = new E2ee(components.e2ee as unknown as E2eeComponentApi);

const link = v.any();
const fromSeq = v.optional(v.number());

// ---- the user directory (global:main): user sigchains and vault slots

/** Appends a link to the caller's own user chain (onboarding's `init` + `add_device`, a paired device...). */
export const appendUserLink = mutation({ args: { link }, handler: (ctx, a) => e2ee.appendUserLink(ctx as never, a.link as never) });
/** A user's chain, in pages (`collectSigchainPages`): verified by the client before any key in it is used. */
export const userLinks = query({ args: { userId: v.string(), fromSeq }, handler: (ctx, a) => e2ee.userLinks(ctx as never, a.userId, a.fromSeq ? { fromSeq: a.fromSeq } : {}) });
/** The caller's vault slots (the Master Key sealed under a passphrase, the Recovery Key, a passkey PRF). */
export const vaultSlots = query({ args: {}, handler: (ctx) => e2ee.vaultSlots(ctx as never) });
export const putVaultSlots = mutation({ args: { slots: v.any(), replace: v.optional(v.boolean()) }, handler: (ctx, a) => e2ee.putVaultSlots(ctx as never, a.slots as never, a.replace ? { replace: true } : {}) });

// ---- the org (shard `org:<organizationId>`): its sigchain, keyboxes and grants

/** Appends a signed link to the org's chain (admins of Better Auth whose key the chain authorizes). */
export const appendOrgLink = mutation({ shard: "org", args: { link }, handler: (ctx, a) => e2ee.appendOrgLink(ctx as never, a.link as never) });
/**
 * The org's first links (`org_init`, the creator's member key, epoch 1, the policy) AND the creator's epoch-1 keybox,
 * in ONE transaction of the org's shard: all of it is stored or none of it (never a chain whose epoch secret nobody
 * holds). Each link passes the same checks as `appendOrgLink` (the first is an `org_init` by an owner), then the
 * keyboxes those of `publishKeyboxes`.
 */
export const bootstrapOrg = mutation({
  shard: "org",
  errors: [errors.InvalidBootstrapLinks],
  args: { links: v.array(link), boxes: v.any() },
  handler: (ctx, a) => {
    if (a.links.length < 1 || a.links.length > 8) throw errors.InvalidBootstrapLinks();
    let head: unknown;
    for (const l of a.links) head = e2ee.appendOrgLink(ctx as never, l as never);
    const boxes = e2ee.publishKeyboxes(ctx as never, a.boxes as never);
    return { head, boxes };
  },
});
export const orgLinks = query({ shard: "org", args: { fromSeq }, handler: (ctx, a) => e2ee.orgLinks(ctx as never, a.fromSeq ? { fromSeq: a.fromSeq } : {}) });
/** Keyboxes: a scope secret sealed to each member's User Key (a chain admin publishes them). */
export const publishKeyboxes = mutation({ shard: "org", args: { boxes: v.any() }, handler: (ctx, a) => e2ee.publishKeyboxes(ctx as never, a.boxes as never) });
export const myKeyboxes = query({ shard: "org", args: { after: v.optional(v.any()) }, handler: (ctx, a) => e2ee.myKeyboxes(ctx as never, a.after ? { after: a.after as never } : {}) });

/** O(1) sharing: one grant row (the item's DEK sealed to the target), nothing re-encrypted, no file re-uploaded. */
export const share = mutation({ shard: "org", args: { docId: v.string(), grant: v.any() }, handler: (ctx, a) => e2ee.share(ctx as never, { table: "docs", docId: a.docId, grant: a.grant as never }) });
/** A shared document with the grants for `target` (the grantee's side of `openSharedItem`). */
export const sharedDoc = query({
  shard: "org",
  args: { docId: v.string(), target: v.string() },
  handler: (ctx, a) => e2ee.itemWithGrants(ctx as never, { shard: e2ee.shardOf(e2ee.orgId(ctx)), table: "docs", docId: a.docId, target: a.target }),
});
export const revokeGrant = mutation({ shard: "org", args: { gid: v.string() }, handler: (ctx, a) => e2ee.revokeGrant(ctx as never, a.gid) });
