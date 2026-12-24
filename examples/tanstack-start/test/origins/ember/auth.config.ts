import { defineAuth } from "@freecorps/ember-auth";

// No `trustedOrigins`: what Better Auth trusts besides its own address comes from `defineApp({ origins })`.
export default defineAuth(() => ({
  emailAndPassword: { enabled: true },
  ember: { claims: ({ user }) => ({ user: user.id }) },
}));
