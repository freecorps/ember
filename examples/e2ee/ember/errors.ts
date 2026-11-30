// The app's error codes: thrown by the public functions, typed on the client (`isError(e, api.mail.connect, "NotOrgAdmin")`).
import { defineErrors } from "@freecorps/ember-server";

export const errors = defineErrors({
  NotOrgAdmin: { message: "Only an admin of the organization connects a mailbox", status: 403 },
  /** The address's domain is not verified for the org (`claimDomain`, the DNS TXT record, `verifyDomain`). */
  DomainUnverified: { message: "The mailbox's domain is not verified for this organization", status: 403 },
  /** Another org verified this domain already. */
  DomainTaken: { message: "This domain belongs to another organization", status: 409 },
  /** The mailbox name is connected by another org. */
  MailboxTaken: { message: "This mailbox belongs to another organization", status: 409 },
  /** The key to seal to is not the org scope's current public key as the org's chain holds it. */
  KeyMismatch: { message: "Not the org scope's current public key", status: 409 },
  /** `bootstrapOrg` expects between 1 and 8 initial links. */
  InvalidBootstrapLinks: { message: "bootstrapOrg expects 1 to 8 links", status: 400 },
});
