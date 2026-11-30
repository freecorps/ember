// Better Auth for the encrypted org: email + password and organizations. Ember adds the database, the secret, the
// bearer() and jwt() plugins. Better Auth decides WHO is a member (and their role); the org's signed sigchain decides
// which KEYS belong to them. The server checks both, but only the client's verifier authenticates the keys.
import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "better-auth/plugins";

export default defineAuth({
  emailAndPassword: { enabled: true },
  trustedOrigins: ["http://localhost:5173"],
  plugins: [organization({ async sendInvitationEmail() {} })],
  // Each organization's rows (organization, members, their users) are copied into `org:<organizationId>` as read-only
  // `auth:*` tables: the e2ee helper reads the caller's role there, in the same transaction as the write it guards.
  ember: { replicate: { organization: true } },
});
