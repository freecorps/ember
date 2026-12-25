import { defineAuth } from "@freecorps/ember-auth";

export default defineAuth((env) => ({
  emailAndPassword: { enabled: true },
  trustedOrigins: [String(env.WEB_URL)],
  ember: { claims: ({ user }) => ({ user: user.id }) },
}));
