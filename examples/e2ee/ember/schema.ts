// Three kinds of table side by side: one always encrypted, one mixed, one in clear.
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { e2eeFileRefValidator } from "@freecorps/ember-e2ee/files";

export default defineSchema({
  // One shard per Better Auth organization (`org:<organizationId>`): its chain, keyboxes, grants and documents.
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    /**
     * Encrypted documents ("required": never in clear). Title, body and the reference of an optional encrypted file
     * (its File DEK included) are sealed by the client into `_e2ee`; the server keeps no column for them.
     */
    docs: defineTable({ title: v.string(), body: v.string(), file: v.optional(e2eeFileRefValidator) }).e2ee({ mode: "required", scope: "org", fields: ["title", "body", "file"] }),
    /**
     * Notes ("optional": a MIXED table). `folder` is always in clear; `text` is sealed when the org's signed policy
     * encrypts the `notes` module, in clear otherwise. The server's full-text index covers only the notes in clear;
     * the client's local index covers the encrypted ones (`hybridSearch` merges both).
     */
    notes: defineTable({ folder: v.string(), text: v.string() })
      .e2ee({ mode: "optional", scope: "org", fields: ["text"] })
      .index("by_folder", ["folder"])
      .searchIndex("search_text", { searchField: "text", filterFields: ["folder"] }),
    /**
     * The public key the email component seals inbound mail to (zero-access), per mailbox, in `global:main` where the
     * component runs. Public data: the member opening a message checks the key against the org's verified chain.
     */
    mailboxKeys: defineTable({
      mailbox: v.string(),
      orgId: v.string(),
      scope: v.string(),
      epoch: v.number(),
      wkm: v.union(v.literal("hpke-x25519"), v.literal("hpke-x25519-mlkem768")),
      publicKey: v.bytes(),
    }).index("by_mailbox", ["mailbox"]),
    /**
     * Domains an org claimed for its zero-access mailboxes (`global:main`): `token` goes in a DNS TXT record
     * (`_ember-mail.<domain>`); `verifiedAt` once the server read it there. A mailbox address must be on a domain
     * verified for the org that connects it.
     */
    orgDomains: defineTable({ domain: v.string(), orgId: v.string(), token: v.string(), verifiedAt: v.optional(v.number()) }).index("by_domain", ["domain", "orgId"]),
  },
});
